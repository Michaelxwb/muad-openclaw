import assert from "node:assert/strict";
import test from "node:test";

import {
  MSSWSessionAdapter,
  makeCanonicalRequest,
  makeSignStr,
  computeSignature,
  stripGatewayPrefix,
  PlatformAdapterError,
} from "../dist/index.js";

test("stripGatewayPrefix removes gateway or mssw ingress service prefixes for signing path", () => {
  assert.equal(stripGatewayPrefix("/gateway/mss-auth-acl-service/v1/certification/login_agent"), "/v1/certification/login_agent");
  assert.equal(stripGatewayPrefix("/v1/certification/login_agent"), "/v1/certification/login_agent");
  assert.equal(stripGatewayPrefix("/gateway/mss-auth-acl-service/"), "/");
  // SIT 直连入口：ingress 剥掉 /mss-auth-acl-service 后服务端只看到 /v1/...。
  assert.equal(
    stripGatewayPrefix("/mss-auth-acl-service/v1/certification/login_agent", "MSSW-ADAPTER"),
    "/v1/certification/login_agent",
  );
  // 仅 mssw 走该直连入口；mssp 仍按原路径签名。
  assert.equal(
    stripGatewayPrefix("/mss-auth-acl-service/v1/certification/login_agent", "MSSP-ADAPTER"),
    "/mss-auth-acl-service/v1/certification/login_agent",
  );
});

test("mssw adapter builds SigV4-style Authorization header with HMAC-SHA256 signature", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url, options) => {
    requests.push({
      url: String(url),
      method: options.method,
      authorization: options.headers.Authorization,
      agentNonce: options.headers["Agent-Nonce"],
      contentType: options.headers["Content-Type"],
      branchTag: options.headers["X-Branch-Tag"],
    });
    return new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly; Secure; SameSite=Strict" },
    });
  }, () => 1786361604);

  const credential = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      ak: "agent_ak_test", sk: "secret-sk-value",
    },
  };

  const state = await adapter.refresh({
    credential,
    signal: new AbortController().signal,
  });

  assert.equal(requests[0].url, "https://sitmssw.soar.sangfor.com/gateway/mss-auth-acl-service/v1/certification/login_agent");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].contentType, "application/json");
  assert.equal(requests[0].branchTag, "MSSW-ADAPTER");
  assert.match(requests[0].agentNonce, /^[0-9a-f]{32}$/u);
  assert.match(
    requests[0].authorization,
    /^algorithm=HMAC-SHA256,Access=agent_ak_test,SignedHeaders=content-type;sign-date,Signature=[0-9A-F]+,sign-date=1786361604$/u,
  );

  // Verify signature matches the documented algorithm.
  const expectedCanonical = makeCanonicalRequest(
    "POST",
    "/v1/certification/login_agent",
    "",
    { "content-type": "application/json", "sign-date": "1786361604" },
    "",
  );
  const expectedSignStr = makeSignStr("HMAC-SHA256", "1786361604", expectedCanonical);
  const expectedSignature = computeSignature(expectedSignStr, "secret-sk-value");
  assert.equal(requests[0].authorization.includes(`Signature=${expectedSignature},`), true);

  assert.equal(state.cookies.length, 1);
  assert.equal(state.cookies[0].name, "soc-token");
  assert.equal(state.cookies[0].value, "jwt-value");
  assert.equal(state.cookies[0].httpOnly, true);
  assert.equal(state.cookies[0].secure, true);
  assert.equal(state.cookies[0].sameSite, "Strict");
  assert.equal(state.storageState.cookies.length, 1);
  assert.equal(state.storageState.origins.length, 0);
  assert.equal(JSON.stringify(state).includes("secret-sk-value"), false);
});

test("mssw adapter signs the ingress-stripped path when sessionEndpoint has no /gateway/ prefix", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url, options) => {
    requests.push({ url: String(url), authorization: options.headers.Authorization });
    return new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" },
    });
  }, () => 1786361604);

  const credential = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/mss-auth-acl-service/v1/certification/login_agent",
      ak: "agent_ak_test", sk: "secret-sk-value",
    },
  };

  await adapter.refresh({ credential, signal: new AbortController().signal });

  // HTTP 请求保留完整入口前缀，签名只用服务端实际看到的 /v1/... 路径。
  assert.equal(requests[0].url, "https://sitmssw.soar.sangfor.com/mss-auth-acl-service/v1/certification/login_agent");
  const expectedCanonical = makeCanonicalRequest(
    "POST",
    "/v1/certification/login_agent",
    "",
    { "content-type": "application/json", "sign-date": "1786361604" },
    "",
  );
  const expectedSignature = computeSignature(
    makeSignStr("HMAC-SHA256", "1786361604", expectedCanonical),
    "secret-sk-value",
  );
  assert.equal(requests[0].authorization.includes(`Signature=${expectedSignature},`), true);
});

test("mssw adapter fetches CSRF token before login when csrfEnabled is true", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url, options) => {
    requests.push({ url: String(url), method: options.method, headers: options.headers, signal: options.signal });
    if (String(url).endsWith("/v1/certification/get_token")) {
      return new Response("", {
        status: 200,
        headers: { "set-cookie": "csrf_token=csrf-value; Path=/; HttpOnly" },
      });
    }
    return new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" },
    });
  }, () => 1786361604);

  const credential = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      ak: "agent_ak_test", sk: "secret-sk-value",
      csrfEnabled: true,
    },
  };

  const controller = new AbortController();
  await adapter.refresh({ credential, signal: controller.signal });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://sitmssw.soar.sangfor.com/v1/certification/get_token");
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].signal, controller.signal);
  assert.equal(requests[1].url, "https://sitmssw.soar.sangfor.com/gateway/mss-auth-acl-service/v1/certification/login_agent");
  assert.equal(requests[1].headers["x-csrftoken"], "csrf-value");
  assert.equal(requests[1].signal, controller.signal);
});

test("mssw adapter health validation returns false on 401 and clears cache for re-login", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url, options) => {
    requests.push({ url: String(url), method: options.method, cookie: options.headers.Cookie });
    return new Response("ok", { status: requests.length === 1 ? 200 : 401 });
  });
  const credential = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      healthEndpoint: "/v1/rtt",
      ak: "agent_ak_test", sk: "secret-sk-value",
    },
  };
  const state = {
    cookies: [{ name: "soc-token", value: "jwt-value", domain: "sitmssw.soar.sangfor.com", path: "/" }],
    storageState: { cookies: [], origins: [] },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };

  assert.equal(await adapter.validate({ credential, signal: new AbortController().signal, state }), true);
  assert.equal(await adapter.validate({ credential, signal: new AbortController().signal, state }), false);
  assert.equal(requests[0].url, "https://sitmssw.soar.sangfor.com/v1/rtt");
  assert.equal(requests[0].cookie, "soc-token=jwt-value");
});

test("mssw adapter rejects 401 login as authentication failure", async () => {
  const adapter = new MSSWSessionAdapter(async () => new Response("", { status: 401 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: {
          baseUrl: "https://sitmssw.soar.sangfor.com",
          sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
          ak: "agent_ak_test", sk: "secret-sk-value",
        },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.authenticationFailed
      && error.reason === "auth_failed",
  );
});

test("mssw adapter reports a clear message when login returns no cookies", async () => {
  const adapter = new MSSWSessionAdapter(async () =>
    new Response(JSON.stringify({ code: 0, msg: "ok" }), { status: 200 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: {
          baseUrl: "https://sitmssw.soar.sangfor.com",
          sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
          ak: "agent_ak_test", sk: "secret-sk-value",
        },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.reason === "service_error"
      && error.message === "platform login succeeded without session cookies",
  );
});

test("mssw adapter rejects credentials missing ak/sk", async () => {
  const adapter = new MSSWSessionAdapter(async () => new Response("", { status: 200 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: { baseUrl: "https://sitmssw.soar.sangfor.com", sessionEndpoint: "/login" },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.authenticationFailed === true
      && error.retryable === false
      && error.reason === "missing_credential",
  );
});

// MSSW login_agent handler 永远返回 HTTP 200，业务错误码在 JSON body 的 code 字段。
// 下面用例覆盖各业务码 → PlatformAdapterError(authenticationFailed, retryable, reason, message, businessCode) 映射，
// message 必须原样透传服务端 body 的 msg 字段。与 mss-auth/internal/types/constant.go 对齐。
test("mssw adapter treats body code:9348 as authentication failure (not retryable)", async () => {
  const adapter = new MSSWSessionAdapter(async () =>
    new Response(JSON.stringify({ code: 9348, msg: "认证失败", data: [] }), { status: 200 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: {
          baseUrl: "https://sitmssw.soar.sangfor.com",
          sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
          ak: "agent_ak_test", sk: "secret-sk-value",
        },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.authenticationFailed === true
      && error.retryable === false
      && error.reason === "auth_failed"
      && error.businessCode === 9348
      && error.message === "认证失败",
  );
});

test("mssw adapter treats body code:9001 (ParamsErr) as authentication failure", async () => {
  const adapter = new MSSWSessionAdapter(async () =>
    new Response(JSON.stringify({ code: 9001, msg: "params error", data: [] }), { status: 200 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: {
          baseUrl: "https://sitmssw.soar.sangfor.com",
          sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
          ak: "agent_ak_test", sk: "secret-sk-value",
        },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.authenticationFailed === true
      && error.retryable === false
      && error.reason === "params_error"
      && error.businessCode === 9001
      && error.message === "params error",
  );
});

test("mssw adapter treats body code:9000 (ServiceErr) as retryable", async () => {
  const adapter = new MSSWSessionAdapter(async () =>
    new Response(JSON.stringify({ code: 9000, msg: "service error", data: [] }), { status: 200 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: {
          baseUrl: "https://sitmssw.soar.sangfor.com",
          sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
          ak: "agent_ak_test", sk: "secret-sk-value",
        },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.authenticationFailed === false
      && error.retryable === true
      && error.reason === "service_error"
      && error.businessCode === 9000
      && error.message === "service error",
  );
});

test("mssw adapter treats body code:12000 (AccountLocked) as retryable", async () => {
  const adapter = new MSSWSessionAdapter(async () =>
    new Response(JSON.stringify({ code: 12000, msg: "account locked", data: [] }), { status: 200 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: {
          baseUrl: "https://sitmssw.soar.sangfor.com",
          sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
          ak: "agent_ak_test", sk: "secret-sk-value",
        },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.authenticationFailed === false
      && error.retryable === true
      && error.reason === "account_locked"
      && error.businessCode === 12000
      && error.message === "account locked",
  );
});

test("mssw adapter treats body code:12001 (RateLimited) as retryable", async () => {
  const adapter = new MSSWSessionAdapter(async () =>
    new Response(JSON.stringify({ code: 12001, msg: "rate limited", data: [] }), { status: 200 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: {
          baseUrl: "https://sitmssw.soar.sangfor.com",
          sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
          ak: "agent_ak_test", sk: "secret-sk-value",
        },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.authenticationFailed === false
      && error.retryable === true
      && error.reason === "rate_limited"
      && error.businessCode === 12001
      && error.message === "rate limited",
  );
});

test("mssw adapter treats unknown body code as retryable service error and forwards server msg", async () => {
  const adapter = new MSSWSessionAdapter(async () =>
    new Response(JSON.stringify({ code: 99999, msg: "unknown failure", data: [] }), { status: 200 }));
  await assert.rejects(
    () => adapter.refresh({
      credential: {
        humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
        platform: "mssw", credentialFingerprint: "sha256:credential",
        credentials: {
          baseUrl: "https://sitmssw.soar.sangfor.com",
          sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
          ak: "agent_ak_test", sk: "secret-sk-value",
        },
      },
      signal: new AbortController().signal,
    }),
    (error) => error instanceof PlatformAdapterError
      && error.authenticationFailed === false
      && error.retryable === true
      && error.reason === "unknown"
      && error.businessCode === 99999
      && error.message === "unknown failure",
  );
});

test("mssw adapter emits login request log through the injected log callback", async () => {
  const logs = [];
  const log = (message) => logs.push(message);
  const credential = () => ({
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      ak: "agent_ak_test", sk: "secret-sk-value",
    },
  });

  const ok = new MSSWSessionAdapter(
    async () => new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" },
    }),
    () => 1786361604, undefined, undefined, log,
  );
  await ok.refresh({ credential: credential(), signal: new AbortController().signal });
  assert.equal(logs.some((msg) => msg.includes("platform=mssw") && msg.includes("login request") && msg.includes("path=/v1/certification/login_agent")), true);
});

test("mssw adapter applies hostHeader dict to the login request and keeps the signature", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url, options) => {
    requests.push({ url: String(url), method: options.method, headers: options.headers });
    return new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" },
    });
  }, () => 1786361604);

  const credential = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      ak: "agent_ak_test", sk: "secret-sk-value",
      hostHeader: { Host: "inner.sangfor.com.cn", "X-Custom": "abc" },
    },
  };

  await adapter.refresh({ credential, signal: new AbortController().signal });

  assert.equal(requests[0].headers.Host, "inner.sangfor.com.cn");
  assert.equal(requests[0].headers["X-Custom"], "abc");
  assert.match(requests[0].headers.Authorization, /^algorithm=HMAC-SHA256,Access=agent_ak_test,/u);
});

test("mssw adapter applies hostHeader to CSRF and health requests", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url, options) => {
    requests.push({ url: String(url), method: options.method, headers: options.headers });
    if (String(url).endsWith("/v1/certification/get_token")) {
      return new Response("", { status: 200, headers: { "set-cookie": "csrf_token=csrf-value; Path=/; HttpOnly" } });
    }
    return new Response("", { status: 200, headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" } });
  }, () => 1786361604);

  const credential = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      healthEndpoint: "/v1/rtt",
      ak: "agent_ak_test", sk: "secret-sk-value",
      csrfEnabled: true,
      hostHeader: { Host: "inner.sangfor.com.cn" },
    },
  };

  await adapter.refresh({ credential, signal: new AbortController().signal });
  await adapter.validate({
    credential,
    signal: new AbortController().signal,
    state: {
      cookies: [{ name: "soc-token", value: "jwt-value", domain: "sitmssw.soar.sangfor.com", path: "/" }],
      storageState: { cookies: [], origins: [] },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });

  assert.equal(requests.length, 3);
  assert.equal(requests[0].url, "https://sitmssw.soar.sangfor.com/v1/certification/get_token");
  assert.equal(requests[0].headers.Host, "inner.sangfor.com.cn");
  assert.equal(requests[1].url, "https://sitmssw.soar.sangfor.com/gateway/mss-auth-acl-service/v1/certification/login_agent");
  assert.equal(requests[1].headers.Host, "inner.sangfor.com.cn");
  assert.equal(requests[2].url, "https://sitmssw.soar.sangfor.com/v1/rtt");
  assert.equal(requests[2].headers.Host, "inner.sangfor.com.cn");
  assert.equal(requests[2].headers.Cookie, "soc-token=jwt-value");
});

test("mssw adapter sends no Host header when hostHeader is not configured", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url, options) => {
    requests.push({ url: String(url), method: options.method, headers: options.headers });
    return new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" },
    });
  }, () => 1786361604);

  const credential = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      ak: "agent_ak_test", sk: "secret-sk-value",
    },
  };

  await adapter.refresh({ credential, signal: new AbortController().signal });

  assert.equal(requests[0].headers.Host, undefined);
});

test("mssw adapter rejects malformed hostHeader values", async () => {
  const adapter = new MSSWSessionAdapter(async () => new Response("", { status: 200 }));
  const base = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      ak: "agent_ak_test", sk: "secret-sk-value",
    },
  };
  const expectMissing = (error) => error instanceof PlatformAdapterError
    && error.authenticationFailed === true
    && error.reason === "missing_credential";
  await assert.rejects(
    () => adapter.refresh({
      credential: { ...base, credentials: { ...base.credentials, hostHeader: "inner.sangfor.com.cn" } },
      signal: new AbortController().signal,
    }),
    expectMissing,
  );
  await assert.rejects(
    () => adapter.refresh({
      credential: { ...base, credentials: { ...base.credentials, hostHeader: { Host: "" } } },
      signal: new AbortController().signal,
    }),
    expectMissing,
  );
});

test("mssw adapter lets the platform authPath override the credential sessionEndpoint", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url, options) => {
    requests.push({ url: String(url), authorization: options.headers.Authorization });
    if (String(url).endsWith("/get_token")) {
      return new Response("", {
        status: 200,
        headers: { "set-cookie": "csrf_token=csrf-value; Path=/; HttpOnly" },
      });
    }
    return new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" },
    });
  }, () => 1786361604);

  const credential = {
    humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
    platform: "mssw", credentialFingerprint: "sha256:credential",
    authPath: "/mss-auth-acl-service/v1/certification/login_agent",
    credentials: {
      baseUrl: "https://sitmssw.soar.sangfor.com",
      // Unchanged legacy value: the platform config wins, the user credential is not edited.
      sessionEndpoint: "/gateway/mss-auth-acl-service/v1/certification/login_agent",
      ak: "agent_ak_test", sk: "secret-sk-value", csrfEnabled: true,
    },
  };

  await adapter.refresh({ credential, signal: new AbortController().signal });

  assert.equal(
    requests[0].url,
    "https://sitmssw.soar.sangfor.com/mss-auth-acl-service/v1/certification/get_token",
  );
  assert.equal(
    requests[1].url,
    "https://sitmssw.soar.sangfor.com/mss-auth-acl-service/v1/certification/login_agent",
  );
  const expectedCanonical = makeCanonicalRequest(
    "POST", "/v1/certification/login_agent", "",
    { "content-type": "application/json", "sign-date": "1786361604" }, "",
  );
  const expectedSignature = computeSignature(
    makeSignStr("HMAC-SHA256", "1786361604", expectedCanonical),
    "secret-sk-value",
  );
  assert.equal(requests[1].authorization.includes(`Signature=${expectedSignature},`), true);
});

test("mssw adapter accepts a platform authPath when the credential has no sessionEndpoint", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url) => {
    requests.push(String(url));
    return new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" },
    });
  });

  await adapter.refresh({
    credential: {
      humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
      platform: "mssw", credentialFingerprint: "sha256:credential",
      authPath: "/mss-auth-acl-service/v1/certification/login_agent",
      credentials: {
        baseUrl: "https://sitmssw.soar.sangfor.com", ak: "agent_ak_test", sk: "secret-sk-value",
      },
    },
    signal: new AbortController().signal,
  });

  assert.deepEqual(requests, [
    "https://sitmssw.soar.sangfor.com/mss-auth-acl-service/v1/certification/login_agent",
  ]);
});

test("mssw adapter validation accepts a platform authPath when the credential has no sessionEndpoint", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url) => {
    requests.push(String(url));
    return new Response("ok", { status: 200 });
  });

  const state = {
    cookies: [{ name: "soc-token", value: "jwt-value", domain: "sitmssw.soar.sangfor.com", path: "/" }],
    storageState: { cookies: [], origins: [] },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const valid = await adapter.validate({
    credential: {
      humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
      platform: "mssw", credentialFingerprint: "sha256:credential",
      authPath: "/mss-auth-acl-service/v1/certification/login_agent",
      credentials: {
        baseUrl: "https://sitmssw.soar.sangfor.com",
        healthEndpoint: "/v1/rtt", ak: "agent_ak_test", sk: "secret-sk-value",
      },
    },
    signal: new AbortController().signal,
    state,
  });

  assert.equal(valid, true);
  assert.deepEqual(requests, ["https://sitmssw.soar.sangfor.com/v1/rtt"]);
});

test("mssw adapter refuses an authPath that leaves the baseUrl origin", async () => {
  let calls = 0;
  const adapter = new MSSWSessionAdapter(async () => {
    calls += 1;
    return new Response("", { status: 200 });
  });

  for (const authPath of ["//evil.example/x", "https://evil.example/x", "/\\evil.example/x"]) {
    await assert.rejects(
      () => adapter.refresh({
        credential: {
          humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
          platform: "mssw", credentialFingerprint: "sha256:credential",
          authPath,
          credentials: {
            baseUrl: "https://sitmssw.soar.sangfor.com", ak: "agent_ak_test", sk: "secret-sk-value",
          },
        },
        signal: new AbortController().signal,
      }),
      (error) => error instanceof PlatformAdapterError
        && error.reason === "invalid_endpoint"
        && error.authenticationFailed === true && error.retryable === false,
    );
  }
  assert.equal(calls, 0);
});

test("mssw adapter fetches the CSRF token from the entry named by the credential sessionEndpoint", async () => {
  const requests = [];
  const adapter = new MSSWSessionAdapter(async (url) => {
    requests.push(String(url));
    if (String(url).endsWith("/get_token")) {
      return new Response("", {
        status: 200,
        headers: { "set-cookie": "csrf_token=csrf-value; Path=/; HttpOnly" },
      });
    }
    return new Response("", {
      status: 200,
      headers: { "set-cookie": "soc-token=jwt-value; Path=/; HttpOnly" },
    });
  });

  await adapter.refresh({
    credential: {
      humanUserId: "user-a", podId: "pod-a", agentId: "alice", skillName: "mssw-query",
      platform: "mssw", credentialFingerprint: "sha256:credential",
      credentials: {
        baseUrl: "https://sitmssw.soar.sangfor.com",
        sessionEndpoint: "/mss-auth-acl-service/v1/certification/login_agent",
        ak: "agent_ak_test", sk: "secret-sk-value", csrfEnabled: true,
      },
    },
    signal: new AbortController().signal,
  });

  assert.deepEqual(requests, [
    "https://sitmssw.soar.sangfor.com/mss-auth-acl-service/v1/certification/get_token",
    "https://sitmssw.soar.sangfor.com/mss-auth-acl-service/v1/certification/login_agent",
  ]);
});
