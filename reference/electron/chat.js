"use strict";
/* Chat orchestration: persist -> build context -> provider -> persist.
 *
 * The ordering matters and is the whole point of this file. The user's message
 * is committed BEFORE the network call, in its own transaction. If the request
 * then fails, the message is still there — the conversation is never rolled
 * back because a provider was rate-limited.
 *
 * A failure produces no assistant message. Fabricating one would put words in
 * the model's mouth and permanently corrupt the conversation record; the error
 * is returned to the renderer to display as a transient state instead.
 */

const context = require("./context");
const providers = require("./ai/provider");

async function send({ api, chatNodeId, text, providerId, model }){
  const chat = api.getNode(chatNodeId);
  if (!chat) throw new Error("No such chat: " + chatNodeId);
  if (chat.type !== "chat") throw new Error("Not a chat node: " + chatNodeId);

  const useProvider = providerId || chat.provider || "anthropic";
  const useModel = model || chat.model || providers.get(useProvider).defaultModel;

  // 1. Persist the user's turn first, and commit it.
  const userMessage = api.appendMessage({
    nodeId: chatNodeId, role: "user", content: text, actor: "user"
  });

  // 2. Build context from the graph — request-time only, never written back.
  const pkg = context.build(api, { chatNodeId });
  const prompt = context.toPrompt(pkg);

  // 3. Call the provider. Anything past here can fail without losing the turn.
  const started = Date.now();
  let result;
  try {
    result = await providers.get(useProvider).generate({
      system: prompt.system,
      messages: prompt.messages,
      model: useModel
    });
  } catch (err){
    return {
      ok: false,
      userMessage,
      error: {
        message: err.message,
        kind: err.kind || "provider_error",
        retryable: Boolean(err.retryable)
      },
      contextStats: pkg.stats
    };
  }

  // 4. Persist the reply. Message metadata records which model produced it and
  //    exactly which context nodes fed it — per-message provenance, distinct
  //    from the chat's own provider/model setting.
  const assistantMessage = api.appendMessage({
    nodeId: chatNodeId,
    role: "assistant",
    content: result.text,
    actor: "ai",
    metadata: {
      provider: result.provider,
      model: result.model,
      stopReason: result.stopReason,
      usage: result.usage,
      latencyMs: Date.now() - started,
      contextSources: [
        ...(pkg.project ? [pkg.project.source] : []),
        pkg.chat.source,
        ...pkg.pinnedNodes.map(n => n.source),
        ...pkg.connectedNodes.map(n => n.source)
      ]
    }
  });

  return { ok: true, userMessage, assistantMessage, contextStats: pkg.stats };
}

module.exports = { send };
