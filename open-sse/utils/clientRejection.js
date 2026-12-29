import { CLIENT_REJECTED_CODE, CLIENT_REJECTED_MESSAGE, CLIENT_REJECTION_CODES, CLIENT_REJECTION_MESSAGES } from "../config/errorConfig.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { RESPONSES_EVENT } from "../translator/schema/streamEvents.js";
import { RESPONSES_STATUS } from "../translator/schema/finishReasons.js";
import { createErrorResult } from "./error.js";
import { parseSSELine } from "./streamHelpers.js";

const isRejectionCode = (code) => typeof code === "string" && CLIENT_REJECTION_CODES.has(code.toLowerCase().trim());

// Only inspect error envelopes. Never match text in model output, tool calls,
// request echoes, or arbitrary fields of a successful response.
export function getResponseError(data, event = data?.type) {
  if (data?.error) return data.error;
  if (data?.response?.error) return data.response.error;
  if (isRejectionCode(data?.code) || event === "error" || event === "permission_error" || event === RESPONSES_EVENT.FAILED ||
      data?.status === RESPONSES_STATUS.FAILED || data?.response?.status === RESPONSES_STATUS.FAILED) {
    return data || { message: "Upstream response failed" };
  }
  return null;
}

// Never echo a whole error body or identifiers included by a gateway. Only
// return the matching policy text, with a generic explanation for code-only errors.
function clientRejectionMessage(error) {
  const message = typeof error === "string" ? error : error?.message;
  if (typeof message === "string") {
    for (const pattern of CLIENT_REJECTION_MESSAGES) {
      const match = pattern.exec(message.trim());
      if (match) return match[0];
    }
  }
  return isRejectionCode(error) || isRejectionCode(error?.code) || isRejectionCode(error?.type)
    ? CLIENT_REJECTED_MESSAGE : null;
}

// A non-2xx response may contain JSON, SSE or a plain error message. Use the
// same check before an executor retry and when handling the final response.
export function httpClientRejectionMessage(body) {
  if (typeof body === "string" && /^(?:data|event):/m.test(body)) {
    let event;
    for (const line of body.split(/\r?\n/)) {
      if (!line) event = undefined;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (!line.startsWith("data:")) continue;
      const message = clientRejectionMessage(getResponseError(parseSSELine(line), event));
      if (message) return message;
    }
    return null;
  }
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { /* plain HTTP error */ }
  }
  return clientRejectionMessage(getResponseError(body) || body);
}

export function clientRejectedResult(message) {
  const status = HTTP_STATUS.FORBIDDEN;
  const error = { type: "permission_error", code: CLIENT_REJECTED_CODE, message };
  const headers = { "Access-Control-Allow-Origin": "*", "x-should-retry": "false" };
  return {
    success: false, clientRejected: true, status, error: message,
    response: Response.json({ type: "error", error }, { status, headers }),
  };
}

export function upstreamFailure(error, compatible, fallbackMessage = "Upstream SSE stream failed") {
  const rejection = compatible && clientRejectionMessage(error);
  if (rejection) return clientRejectedResult(rejection);
  const status = Number(error?.status);
  const message = typeof error === "string" ? error : error?.message;
  return createErrorResult(
    Number.isInteger(status) && status >= 400 && status <= 599 ? status : HTTP_STATUS.BAD_GATEWAY,
    typeof message === "string" && message ? message : fallbackMessage
  );
}
