const TAGS =
  "meta|html|head|body|div|table|tbody|thead|tr|td|th|p|span|a|img|h[1-6]|br|hr|strong|b|em|i|ul|ol|li|style|title|center|font|blockquote";
// The tell-tale of leaked email source: a layout tag carrying attributes.
// A message that merely mentions "<div>" is left alone.
const LEAK = "(?:meta|div|table|td)\\s+[a-z-]+\\s*=";
const ESCAPED_TAG = new RegExp(`&lt;(?:!doctype|/?(?:${TAGS})\\b)(?:(?!&lt;|&gt;)[\\s\\S])*?&gt;`, "gi");
const RAW_TAG = new RegExp(`<(?:!doctype|/?(?:${TAGS})\\b)[^<>]*>`, "gi");

/** Removes HTML source that shows up as visible text inside an email. */
export function stripLeakedMarkup(body: string): string {
  if (!body) return body;
  let out = body;
  // Escaped source (inside an HTML or plain body).
  if ((out.match(new RegExp(`&lt;${LEAK}`, "gi"))?.length ?? 0) >= 2)
    out = out.replace(ESCAPED_TAG, "");
  // Raw source in a body that is otherwise plain text (it doesn't start as HTML).
  if (
    !/^\s*</.test(out) &&
    !/<\/(div|p|table|body|html)>\s*$/i.test(out) &&
    (out.match(new RegExp(`<${LEAK}`, "gi"))?.length ?? 0) >= 2
  )
    out = out.replace(RAW_TAG, "").replace(/\n\s*\n\s*\n+/g, "\n\n");
  return out;
}