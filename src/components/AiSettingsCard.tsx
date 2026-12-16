"use client";

import { useEffect, useState } from "react";
import {
  AI_PROVIDERS,
  DEFAULT_MODELS,
  PRESET_MODELS,
  PROVIDER_LABELS,
  type AiProvider,
} from "@/lib/ai-models";
import { api } from "@/lib/api-client";
import Select from "@/components/Select";
import { useToast } from "@/components/Toast";

export default function AiSettingsCard() {
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [savedProvider, setSavedProvider] = useState<AiProvider | null>(null);
  const [savedBaseUrl, setSavedBaseUrl] = useState<string>("");
  const [provider, setProvider] = useState<AiProvider>("gemini");
  const [model, setModel] = useState(DEFAULT_MODELS.gemini);
  const [customModel, setCustomModel] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [keyHint, setKeyHint] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getAiSettings()
      .then((res) => {
        if (cancelled) return;
        setConfigured(res.configured);
        setSavedProvider(res.configured ? res.provider : null);
        setSavedBaseUrl(res.configured ? (res.baseUrl ?? "") : "");
        setProvider(res.provider);
        setModel(res.model);
        const presets = PRESET_MODELS[res.provider] ?? [];
        setCustomModel(presets.length === 0 || !presets.includes(res.model));
        setBaseUrl(res.baseUrl ?? "");
        setKeyHint(res.keyHint);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function onProviderChange(next: AiProvider) {
    setProvider(next);
    setFetchedModels([]);
    setError(null);
    const presets = PRESET_MODELS[next] ?? [];
    if (presets.length > 0) {
      setModel(DEFAULT_MODELS[next] || presets[0]);
      setCustomModel(false);
    } else {
      setModel("");
      setCustomModel(true);
    }
    if (next !== "openai_compatible") {
      setBaseUrl("");
    }
  }

  async function onSave(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);

    const trimmedModel = model.trim();
    if (!trimmedModel) {
      setError("Model name is required");
      return;
    }
    if (provider === "openai_compatible" && !baseUrl.trim()) {
      setError("Base URL is required for OpenAI-compatible providers");
      return;
    }
    const normBase = provider === "openai_compatible" ? baseUrl.trim().replace(/\/+$/, "") : "";
    const normSavedBase = savedBaseUrl.trim().replace(/\/+$/, "");
    const requiresFreshKey =
      !configured ||
      (savedProvider !== null && savedProvider !== provider) ||
      (provider === "openai_compatible" && savedProvider === "openai_compatible" && normBase !== normSavedBase);

    if (requiresFreshKey && !apiKey.trim()) {
      setError(
        configured
          ? "Enter a new API key when changing provider or Base URL"
          : "Enter your API key",
      );
      return;
    }

    setSaving(true);
    try {
      const saved = await api.saveAiSettings({
        provider,
        model: trimmedModel,
        baseUrl: provider === "openai_compatible" ? baseUrl.trim() : null,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setConfigured(saved.configured);
      setSavedProvider(saved.provider);
      setSavedBaseUrl(saved.baseUrl ?? "");
      setKeyHint(saved.keyHint);
      // Show exactly what the server stored (trimmed model, normalized
      // base URL), not the pre-save form text.
      setProvider(saved.provider);
      setModel(saved.model);
      setBaseUrl(saved.baseUrl ?? "");
      setApiKey("");
      toast("AI provider settings saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save AI settings");
    } finally {
      setSaving(false);
    }
  }

  async function onRemove() {
    setError(null);
    setRemoving(true);
    try {
      await api.deleteAiSettings();
      setConfigured(false);
      setSavedProvider(null);
      setSavedBaseUrl("");
      setKeyHint(null);
      setApiKey("");
      setProvider("gemini");
      setModel(DEFAULT_MODELS.gemini);
      setFetchedModels([]);
      setCustomModel(false);
      setBaseUrl("");
      toast("AI API key removed", "info");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove AI key");
    } finally {
      setRemoving(false);
    }
  }

  async function onFetchModels() {
    setError(null);
    if (provider === "openai_compatible" && !baseUrl.trim()) {
      setError("Enter Base URL first");
      return;
    }
    setFetchingModels(true);
    try {
      const res = await api.listAiModels({
        provider,
        baseUrl: provider === "openai_compatible" ? baseUrl.trim() : null,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setFetchedModels(res.models);
      if (res.models.length > 0) {
        setCustomModel(false);
        if (!model.trim()) {
          setModel(res.models[0]);
        }
        toast(`Loaded ${res.models.length} model${res.models.length === 1 ? "" : "s"}`, "info");
      } else {
        toast("Provider returned no models", "info");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not fetch models");
    } finally {
      setFetchingModels(false);
    }
  }

  const presets = PRESET_MODELS[provider] ?? [];
  const modelOptions = Array.from(
    new Set([
      ...fetchedModels,
      ...presets,
      ...(model.trim() && !customModel ? [model.trim()] : []),
    ]),
  );

  const normBase = provider === "openai_compatible" ? baseUrl.trim().replace(/\/+$/, "") : "";
  const normSavedBase = savedBaseUrl.trim().replace(/\/+$/, "");
  const keyChangeNeeded =
    !configured ||
    (savedProvider !== null && savedProvider !== provider) ||
    (provider === "openai_compatible" && savedProvider === "openai_compatible" && normBase !== normSavedBase);

  return (
    <section className="panel mt-2 p-3">
      <div className="flex items-center justify-between">
        <h2 className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">
          In-app AI Assistant
        </h2>
        <span className="num text-2xs text-ink-faint">
          {loading ? "Loading…" : configured ? `Active (${keyHint ?? "saved"})` : "Not configured"}
        </span>
      </div>

      <p className="mt-1 text-2xs text-ink-faint">
        Bring your own API key to log meals, scan nutrition labels &amp; receipts, search macros online, and draft progressive-overload workouts directly inside rationd. Keys are encrypted at rest and never returned to the browser.
      </p>

      <form onSubmit={onSave} className="mt-2.5 space-y-2.5">
        <div className="grid gap-2.5 min-[560px]:grid-cols-2">
          <div>
            <label
              htmlFor="ai-provider"
              className="block text-2xs uppercase tracking-wider text-ink-faint"
            >
              Provider
            </label>
            <Select
              id="ai-provider"
              value={provider}
              onChange={(e) => onProviderChange(e.target.value as AiProvider)}
              wrapClassName="mt-1 block"
              disabled={loading || saving}
            >
              {AI_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_LABELS[p]}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="ai-model"
                className="block text-2xs uppercase tracking-wider text-ink-faint"
              >
                Model
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void onFetchModels()}
                  disabled={loading || saving || fetchingModels}
                  className="text-2xs text-ink-faint hover:text-ink disabled:opacity-50"
                >
                  {fetchingModels ? "Fetching…" : "Fetch models"}
                </button>
                {modelOptions.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setCustomModel((v) => !v)}
                    className="text-2xs text-ink-faint hover:text-ink"
                  >
                    {customModel ? "Use list" : "Custom"}
                  </button>
                )}
              </div>
            </div>
            {modelOptions.length > 0 && !customModel ? (
              <Select
                id="ai-model"
                value={modelOptions.includes(model) ? model : modelOptions[0]}
                onChange={(e) => setModel(e.target.value)}
                wrapClassName="mt-1 block"
                disabled={loading || saving}
              >
                {modelOptions.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            ) : (
              <input
                id="ai-model"
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={
                  provider === "openai_compatible"
                    ? "e.g. google/gemini-4-hydrogen"
                    : "Enter model ID"
                }
                className="field mt-1 w-full"
                disabled={loading || saving}
              />
            )}
          </div>
        </div>

        {provider === "openai_compatible" && (
          <div>
            <label
              htmlFor="ai-base-url"
              className="block text-2xs uppercase tracking-wider text-ink-faint"
            >
              Base URL
            </label>
            <input
              id="ai-base-url"
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://openrouter.ai/api/v1"
              className="field mt-1 w-full"
              disabled={loading || saving}
            />
          </div>
        )}

        <div>
          <label
            htmlFor="ai-api-key"
            className="block text-2xs uppercase tracking-wider text-ink-faint"
          >
            API Key
          </label>
          <input
            id="ai-api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={
              keyChangeNeeded
                ? configured
                  ? "Enter a new API key for this provider / URL"
                  : "Paste your API key"
                : `Saved (${keyHint ?? "••••"}) — leave blank to keep`
            }
            className="field mt-1 w-full"
            disabled={loading || saving}
          />
        </div>

        {error && (
          <p
            role="alert"
            className="motion-state-enter rounded px-2.5 py-1.5 text-xs"
            style={{
              background: "color-mix(in srgb, var(--over) 10%, transparent)",
              color: "var(--over)",
            }}
          >
            {error}
          </p>
        )}

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <button
            type="submit"
            disabled={loading || saving || removing}
            className="btn btn-primary"
          >
            {saving ? "Saving…" : configured ? "Update AI settings" : "Save API key"}
          </button>

          {configured && (
            <button
              type="button"
              onClick={onRemove}
              disabled={saving || removing}
              className="btn btn-ghost text-over hover:text-over"
            >
              {removing ? "Removing…" : "Remove key"}
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
