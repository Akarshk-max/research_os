"use strict";
/* Anthropic provider — the one implementation for Phase 2A.
 *
 * Deliberately thin: it maps the neutral {system, messages} shape onto the
 * Messages API and maps failures back onto AIError kinds. It knows nothing
 * about projects, nodes or context construction.
 */

const { AIError } = require("./provider");

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

const MODELS = [
  { id: "claude-opus-5",   label: "Claude Opus 5" },
  { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }
];

function makeProvider({ getApiKey }){
  return {
    id: "anthropic",
    label: "Anthropic",
    models: MODELS,
    defaultModel: "claude-opus-5",

    async isConfigured(){
      return Boolean(await getApiKey());
    },

    async generate({ system, messages, model, maxTokens = 4096, signal }){
      const apiKey = await getApiKey();
      if (!apiKey)
        throw new AIError("No Anthropic API key configured. Add one in Settings.",
                          { kind: "no_key" });
      if (!messages?.length)
        throw new AIError("Nothing to send — the conversation is empty.",
                          { kind: "provider_error" });

      let res;
      try {
        res = await fetch(ENDPOINT, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": API_VERSION
          },
          body: JSON.stringify({
            model: model || this.defaultModel,
            max_tokens: maxTokens,
            system,
            messages
          })
        });
      } catch (err){
        if (err?.name === "AbortError")
          throw new AIError("Request cancelled.", { kind: "cancelled" });
        throw new AIError(`Could not reach the API: ${err.message}`,
                          { kind: "network", retryable: true });
      }

      if (!res.ok){
        let detail = `HTTP ${res.status}`;
        try { const j = await res.json(); detail = j?.error?.message || detail; } catch {}
        const map = {
          401: ["auth", "API key was rejected."],
          403: ["auth", "API key lacks permission for this model."],
          404: ["provider_error", "Unknown model."],
          413: ["provider_error", "Request too large."],
          429: ["rate_limit", "Rate limited — wait a moment and retry."],
          529: ["overloaded", "The API is overloaded — retry shortly."]
        };
        const [kind, msg] = map[res.status] || ["provider_error", detail];
        throw new AIError(res.status in map ? msg : detail,
                          { kind, status: res.status, retryable: kind === "rate_limit" || kind === "overloaded" });
      }

      const json = await res.json();
      if (json.stop_reason === "refusal")
        throw new AIError("The model declined to answer this request.", { kind: "refusal" });

      const text = (json.content || [])
        .filter(b => b.type === "text").map(b => b.text).join("");
      if (!text)
        throw new AIError("The model returned an empty response.", { kind: "provider_error" });

      return {
        text,
        provider: "anthropic",
        model: json.model || model,
        stopReason: json.stop_reason ?? null,
        usage: {
          inputTokens: json.usage?.input_tokens ?? null,
          outputTokens: json.usage?.output_tokens ?? null
        }
      };
    }
  };
}

module.exports = { makeProvider, MODELS };
