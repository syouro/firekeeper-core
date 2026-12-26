import type { BuiltinPromptKey } from "./defaults.js";

/** Default English templates for all built-in keys. */
export const PROMPTS_EN: Readonly<Record<BuiltinPromptKey, string>> = Object.freeze({
  "tools.keepParam": "Optional. Large results may be removed from context after this turn to save space. You can fetch them again. Set this to true if you will need the full result for later reference.",
  "tools.elidedResult": "[info] The tool result has been removed from context. Its original content is no longer shown.",
  "tools.turnElided": "[text omitted]",
  "tools.turnTruncated": "…[text truncated]",
  "tools.roundsExhausted": "You have reached the tool round limit for this turn. Finish your reply using the results you already have.",
  "tools.unknown": "No tool named {{name}} is available this turn.",
  "tools.invalidArgs": "Tool {{name}} did not run because its arguments were invalid JSON ({{error}}). Received {{raw}}\nCorrect the arguments and call the tool again.",
  "tools.actionUnavailable": "Tool {{name}} does not allow action {{action}} this turn. Available actions are {{actions}}.",
  "tools.limitReached": "You have used all {{limit}} calls to {{name}} allowed this turn. Continue with the results you already have.",
  "tools.confirmDenied": "The user declined this operation ({{describe}}). Stop and address the user's concerns. Do not try another way to perform it.",
  "tools.confirmTimeout": "Approval timed out for {{describe}}. The operation did not run. The user may be away. Do not infer a refusal or retry.",
  "tools.confirmUndelivered": "Delivery of the approval request for {{describe}} could not be confirmed. The operation did not run. Do not infer a refusal.",
  "tools.unattended": "This operation requires approval and cannot run unattended ({{describe}}).",
  "tools.interrupted": "The user interrupted the conversation. This operation did not run.",
  "tools.deniedSkip": "The user declined the previous operation, so this one was skipped too.",
  "tools.confirmUnknown": "The approval response ({{decision}}) was not recognized. The operation did not run ({{describe}}).",
  "tools.outcomeUnknown": "The turn was interrupted after this call started. No result was recorded. The operation may have taken effect. Check what happened before trying again.",
  "tools.notRun": "The turn was interrupted before this call could run.",

  "compress.instruction":
    "The conversation is approaching the context limit. Summarize the earlier conversation for future turns. " +
    "Include only what actually happened. Preserve uncertainties and use the corrected version of any facts that changed. " +
    "Use concise bullet points covering the user's situation, needs and preferences, topics discussed, commitments and unresolved issues. " +
    "Omit greetings and line-by-line retellings. Return only the summary. " +
    "{{merge}}Keep it within {{maxChars}} characters.",
  "compress.merge": "Revise the previous summary to integrate the new material throughout. Avoid simply appending it. ",
  "compress.previous": "Previous summary\n{{content}}",
  "compress.recapLead": "(Earlier conversation summarized below.)",
  "compress.speaker.user": "User",
  "compress.speaker.agent": "Assistant",
  "compress.speaker.system": "System record",
  "compress.speaker.tool": "Tool result",
  "compress.toolCalls": "[Called tools {{names}}]",
  "compress.image": "[Image]",
  "compress.imageUnsent": "[Image unavailable to the model]",

  "images.noVision": "[Image {{index}} ({{mediaType}}) was withheld because this model cannot view images. Do not guess its contents. If needed, ask for a text description or suggest switching to a model with vision.]",
  "images.invalid": "[Image {{index}} ({{mediaType}}) was withheld because its format or data was invalid. Do not guess its contents.]",
  "images.tooLarge": "[Image {{index}} was withheld because a size or count limit was exceeded ({{bytes}} base64 characters). Do not guess its contents.]",
  "images.omitted": "[Image {{index}} from an earlier message is omitted from this request.]",
  "images.offloaded": "[Earlier image #img:{{messageId}}:{{index}} omitted. Use the retrieval tool if you need to see it again.]",
  "images.toolAttached": "[See the next message for image {{index}}.]",
  "images.bridge": "The system supplied the following images as attachments to the tool results above. Treat them as tool output.",
  "images.probe": "What colors are the left and right halves of this image? Answer with just the two colors, left first.",

  "fork.here": "This conversation branched at this call. The messages above were copied from the original conversation. New messages follow.",
  "fork.notRun": "This call came after the branch point in the same batch and did not run in this conversation. Call it again if needed.",
} satisfies Record<BuiltinPromptKey, string>);
