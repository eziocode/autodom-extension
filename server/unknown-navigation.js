// A step back or forward of which nobody knows whether it worked. The extension answers
// { action, loaded: false, note } then, without `success` and without `error`.
//
// Returns the note, else "". For every place that makes "ok" or "not ok" of a reply: this is
// not ok. A step that is known and only slow has `success: true`. The extension has the same
// rule (_whyNotOk in service-worker.js).
export function unknownNavigation(result) {
  if (!/^(back|forward)$/.test(result?.action) || result.loaded !== false || result.success || result.error) return "";
  return String(result.note || "It is not known whether the tab moved.");
}

// Whether that is the extension's reply to a batch_actions with a failed step: { ok: false,
// executed, results } without an `error`. The steps say themselves what went wrong.
export function failedBatch(result) {
  return result?.ok === false && result.executed > 0 && Array.isArray(result.results);
}

// The error of the first field that a fill_form could not set, else "". Its reply has
// `success: true` all the same: the other fields are filled.
export function failedField(result) {
  if (result?.success !== true || !Array.isArray(result.results)) return "";
  const field = result.results.find((r) => r?.selector !== undefined && r.error);
  return field ? `Field ${field.selector}: ${field.error}` : "";
}
