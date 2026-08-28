"use strict";
/* Provider abstraction.
 *
 * A provider receives {system, messages, model} — the provider-neutral shape
 * produced by context.toPrompt — and returns {text, usage, model, provider}.
 * Providers never see the research graph, never touch SQLite, and never learn
 * what a node or an edge is. That boundary is what keeps the graph
 * provider-independent (§45): swapping Claude for a local model changes one
 * file in this directory and nothing else.
 *
 * All of this runs in the main process. The renderer cannot reach a provider
 * or an API key.
 */

const registry = new Map();

function register(provider){
  if (!provider?.id || typeof provider.generate !== "function")
    throw new Error("A provider needs an id and a generate() function.");
  registry.set(provider.id, provider);
}

function get(id){
  const p = registry.get(id);
  if (!p) throw new Error(`Unknown AI provider: ${id || "(none set)"}`);
  return p;
}

function list(){
  return [...registry.values()].map(p => ({
    id: p.id, label: p.label, models: p.models ?? [], defaultModel: p.defaultModel ?? null
  }));
}

/* Providers throw AIError so the caller can distinguish "no key configured"
   from "rate limited" from "the network is down", and surface each honestly
   instead of collapsing them into one message. */
class AIError extends Error {
  constructor(message, { kind = "provider_error", status = null, retryable = false } = {}){
    super(message);
    this.name = "AIError";
    this.kind = kind;          // no_key | auth | rate_limit | overloaded | network | refusal | provider_error
    this.status = status;
    this.retryable = retryable;
  }
}

module.exports = { register, get, list, AIError, registry };
