import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Input, InputNumber, Select, Space, Tag } from "@douyinfe/semi-ui";
import { useTranslation } from "react-i18next";
import { api, ApiError } from "../api";
import type { BusinessRequestRule, GlobalResourceConfig, ResourceConfig } from "../api";
import { errorMessage, ErrorDetail } from "../utils/error";
import { FeedbackBanner, PageHeader, PageSection } from "../components/ConsolePage";
import { PlatformSettings } from "../components/platforms/PlatformSettings";
import { AgentGuidanceSettings } from "../components/settings/AgentGuidanceSettings";
import { NotifySettings } from "../components/settings/NotifySettings";
import { useMountedRef } from "../hooks/useMountedRef";
import { memLimitToGB } from "../utils/memLimit";
import styles from "./Settings.module.css";

const RESTART_OPTIONS = [
  { value: "unless-stopped", label: "unless-stopped" },
  { value: "always", label: "always" },
  { value: "on-failure", label: "on-failure" },
  { value: "no", label: "no" },
];

const MAX_SKILL_REQUEST_LIMIT = 1_000_000;
const MAX_BUSINESS_RULE_INTERVAL_MS = 60_000;

// Rules are edited as rows, so each row carries a client-only id for stable
// React keys; the id is stripped from the request payload.
interface FormRule extends BusinessRequestRule {
  id: string;
}

interface ResourceFormState extends Omit<ResourceConfig, "businessRequestRules"> {
  skillRequestLimit: number;
  businessRequestRules: FormRule[];
}

const EMPTY: ResourceFormState = {
  memLimit: "",
  cpuLimit: "",
  restartPolicy: "unless-stopped",
  maxSkillConcurrency: 0,
  maxBrowserConcurrency: 0,
  maxLongTaskConcurrency: 0,
  skillRequestLimit: 0,
  businessRequestRules: [],
};

function newRuleId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function newRule(): FormRule {
  return { id: newRuleId(), match: "exact", path: "", limit: 0, intervalMs: 0 };
}

function businessRulesError(rules: FormRule[]): string | undefined {
  for (const rule of rules) {
    const path = rule.path.trim();
    if (!path.startsWith("/") || /\s/u.test(path)) return "settings.businessRulePathInvalid";
    if (!Number.isInteger(rule.limit) || rule.limit < 0 || rule.limit > MAX_SKILL_REQUEST_LIMIT) {
      return "settings.businessRuleLimitRange";
    }
    if (
      !Number.isInteger(rule.intervalMs) ||
      rule.intervalMs < 0 ||
      rule.intervalMs > MAX_BUSINESS_RULE_INTERVAL_MS
    ) {
      return "settings.businessRuleIntervalRange";
    }
  }
  return undefined;
}

function skillRequestLimitError(value: number): string | undefined {
  if (!Number.isInteger(value)) return "settings.skillRequestLimitInteger";
  if (value < 0 || value > MAX_SKILL_REQUEST_LIMIT) return "settings.skillRequestLimitRange";
  return undefined;
}

export function Settings() {
  const { t } = useTranslation();
  const resources = useGlobalResources();
  return (
    <div>
      <PageHeader title={t("nav.settings")} description={t("settings.pageDescription")} />
      <PageSection
        title={t("settings.resourceDefaults")}
        extra={
          <Space>
            <Tag color={resources.config?.configured ? "green" : "grey"}>
              {resources.config?.configured
                ? t("settings.configured")
                : t("settings.runtimeDefault")}
            </Tag>
            <Button theme="solid" loading={resources.busy} onClick={() => void resources.save()}>
              {t("settings.saveResourceDefaults")}
            </Button>
          </Space>
        }
      >
        <FeedbackBanner error={resources.error} message={resources.message} />
        <ErrorDetail detail={resources.errorDetail} />
        <ResourceForm state={resources} />
      </PageSection>
      <NotifySettings />
      <AgentGuidanceSettings />
      <PlatformSettings />
    </div>
  );
}

type ResourceState = ReturnType<typeof useGlobalResources>;

function ResourceForm({ state }: { state: ResourceState }) {
  const { t } = useTranslation();
  const set = (key: keyof ResourceConfig, value: string | number) =>
    state.setForm((previous) => ({ ...previous, [key]: value }));
  return (
    <div className={styles.formGrid}>
      <label htmlFor="resource-memory">{t("settings.memLimit")}</label>
      <Input
        id="resource-memory"
        aria-label={t("settings.memLimitLabel")}
        value={state.form.memLimit}
        onChange={(value) => set("memLimit", value)}
        placeholder="2"
        suffix="GiB"
      />
      <label htmlFor="resource-cpu">{t("settings.cpuLimit")}</label>
      <Input
        id="resource-cpu"
        aria-label={t("settings.cpuLimitLabel")}
        value={state.form.cpuLimit}
        onChange={(value) => set("cpuLimit", value)}
        placeholder="1.5"
      />
      <label>{t("settings.restartPolicy")}</label>
      <Select
        aria-label={t("settings.restartPolicyLabel")}
        value={state.form.restartPolicy}
        optionList={RESTART_OPTIONS}
        onChange={(value) => set("restartPolicy", String(value ?? ""))}
        style={{ width: "100%" }}
      />
      <NumberField
        label={t("settings.skillConcurrency")}
        value={state.form.maxSkillConcurrency ?? 0}
        onChange={(value) => set("maxSkillConcurrency", value)}
      />
      <NumberField
        label={t("settings.browserConcurrency")}
        value={state.form.maxBrowserConcurrency ?? 0}
        onChange={(value) => set("maxBrowserConcurrency", value)}
      />
      <NumberField
        label={t("settings.longTaskConcurrency")}
        value={state.form.maxLongTaskConcurrency ?? 0}
        onChange={(value) => set("maxLongTaskConcurrency", value)}
      />
      <label htmlFor="resource-skill-request-limit">{t("settings.skillRequestLimit")}</label>
      <div className={styles.field}>
        <InputNumber
          id="resource-skill-request-limit"
          aria-label={t("settings.skillRequestLimitLabel")}
          value={state.form.skillRequestLimit}
          onChange={(value: number | string) => {
            state.clearLimitError();
            set("skillRequestLimit", Number(value ?? 0));
          }}
          style={{ width: "100%" }}
        />
        {state.limitError ? (
          <span role="alert" className={styles.fieldError}>
            {state.limitError}
          </span>
        ) : state.form.skillRequestLimit === 0 ? (
          <span className={styles.fieldHint}>{t("settings.skillRequestLimitUnlimited")}</span>
        ) : null}
      </div>
      <BusinessRulesEditor
        rules={state.form.businessRequestRules}
        error={state.ruleError}
        onChange={(rules) =>
          state.setForm((previous) => ({ ...previous, businessRequestRules: rules }))
        }
      />
    </div>
  );
}

function BusinessRulesEditor({
  rules,
  error,
  onChange,
}: {
  rules: FormRule[];
  error: string;
  onChange: (rules: FormRule[]) => void;
}) {
  const { t } = useTranslation();
  const matchOptions = useMemo(
    () => [
      { value: "exact", label: t("settings.businessRuleMatchExact") },
      { value: "glob", label: t("settings.businessRuleMatchGlob") },
    ],
    [t],
  );
  const update = (id: string, patch: Partial<BusinessRequestRule>) =>
    onChange(rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)));
  return (
    <div className={styles.rulesBlock}>
      <div className={styles.rulesHeader}>
        <div>
          <div className={styles.rulesTitle}>{t("settings.businessRulesTitle")}</div>
          <div className={styles.fieldHint}>{t("settings.businessRulesHint")}</div>
        </div>
        <Button size="small" onClick={() => onChange([...rules, newRule()])}>
          {t("settings.businessRuleAdd")}
        </Button>
      </div>
      {rules.map((rule) => (
        <div key={rule.id} className={styles.ruleRow}>
          <Select
            aria-label={t("settings.businessRuleMatchAria")}
            value={rule.match}
            optionList={matchOptions}
            onChange={(value) => update(rule.id, { match: value === "glob" ? "glob" : "exact" })}
          />
          <Input
            aria-label={t("settings.businessRulePathAria")}
            value={rule.path}
            placeholder={t("settings.businessRulePathPlaceholder")}
            onChange={(path) => update(rule.id, { path })}
          />
          <InputNumber
            aria-label={t("settings.businessRuleLimitAria")}
            value={rule.limit}
            min={0}
            max={MAX_SKILL_REQUEST_LIMIT}
            onChange={(value: number | string) => update(rule.id, { limit: Number(value ?? 0) })}
            style={{ width: "100%" }}
          />
          <InputNumber
            aria-label={t("settings.businessRuleIntervalAria")}
            value={rule.intervalMs / 1000}
            min={0}
            max={MAX_BUSINESS_RULE_INTERVAL_MS / 1000}
            precision={0}
            suffix={t("settings.businessRuleIntervalUnit")}
            onChange={(value: number | string) =>
              update(rule.id, { intervalMs: Math.round(Number(value ?? 0) * 1000) })
            }
            style={{ width: "100%" }}
          />
          <Button
            size="small"
            theme="borderless"
            aria-label={t("settings.businessRuleDeleteAria")}
            onClick={() => onChange(rules.filter((item) => item.id !== rule.id))}
          >
            {t("settings.businessRuleDelete")}
          </Button>
        </div>
      ))}
      {rules.length > 0 ? (
        <div className={styles.fieldHint}>{t("settings.businessRuleColumnsHint")}</div>
      ) : null}
      {error ? (
        <span role="alert" className={styles.fieldError}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

function NumberField(props: { label: string; value: number; onChange: (value: number) => void }) {
  return (
    <>
      <label>{props.label}</label>
      <InputNumber
        aria-label={props.label}
        value={props.value}
        min={0}
        max={1000}
        onChange={(value: number | string) => props.onChange(Number(value ?? 0))}
        style={{ width: "100%" }}
      />
    </>
  );
}

function useGlobalResources() {
  const { t } = useTranslation();
  const [form, setForm] = useState<ResourceFormState>(EMPTY);
  const [config, setConfig] = useState<GlobalResourceConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [limitError, setLimitError] = useState("");
  const [ruleError, setRuleError] = useState("");
  const [error, setError] = useState("");
  const [errorDetail, setErrorDetail] = useState<string | undefined>();
  const [message, setMessage] = useState("");
  const mountedRef = useMountedRef();
  const requestRef = useRef(0);
  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    try {
      const result = await api.getResources();
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setError("");
      setErrorDetail(undefined);
      setConfig(result);
      setForm({
        memLimit: memLimitToGB(result.memLimit),
        cpuLimit: result.cpuLimit,
        restartPolicy: result.restartPolicy,
        maxSkillConcurrency: result.effective.maxSkillConcurrency,
        maxBrowserConcurrency: result.effective.maxBrowserConcurrency,
        maxLongTaskConcurrency: result.effective.maxLongTaskConcurrency,
        skillRequestLimit: result.skillRequestLimit ?? 0,
        businessRequestRules: (result.businessRequestRules ?? []).map((rule) => ({
          id: newRuleId(),
          ...rule,
        })),
      });
    } catch (caught) {
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setError(errorMessage(caught, "settings.loadFailed"));
      setErrorDetail(caught instanceof ApiError ? caught.detail : undefined);
    }
  }, [mountedRef]);
  useEffect(() => {
    void load();
  }, [load]);
  const save = async () => {
    const invalidLimit = skillRequestLimitError(form.skillRequestLimit);
    if (invalidLimit) {
      setLimitError(t(invalidLimit));
      setMessage("");
      return;
    }
    setLimitError("");
    const invalidRule = businessRulesError(form.businessRequestRules);
    if (invalidRule) {
      setRuleError(t(invalidRule));
      setMessage("");
      return;
    }
    setRuleError("");
    setBusy(true);
    setError("");
    setErrorDetail(undefined);
    setMessage("");
    try {
      const result = await api.setResources({
        memLimit: form.memLimit,
        cpuLimit: form.cpuLimit,
        restartPolicy: form.restartPolicy,
        maxSkillConcurrency: form.maxSkillConcurrency,
        maxBrowserConcurrency: form.maxBrowserConcurrency,
        maxLongTaskConcurrency: form.maxLongTaskConcurrency,
        skillRequestLimit: form.skillRequestLimit,
        businessRequestRules: form.businessRequestRules.map((rule) => ({
          match: rule.match,
          path: rule.path.trim(),
          limit: rule.limit,
          intervalMs: rule.intervalMs,
        })),
      });
      if (!mountedRef.current) return;
      setMessage(t("settings.updatedDefaults", { count: result.affectedPodIds.length }));
      await load();
    } catch (caught) {
      if (mountedRef.current) {
        setError(errorMessage(caught, "settings.saveFailed"));
        setErrorDetail(caught instanceof ApiError ? caught.detail : undefined);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };
  return {
    form,
    config,
    busy,
    limitError,
    ruleError,
    clearLimitError: () => setLimitError(""),
    error,
    errorDetail,
    message,
    setForm,
    save,
  };
}
