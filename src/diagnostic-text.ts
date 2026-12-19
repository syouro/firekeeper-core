const mask = "[redacted]";
const credential = /((?:^|[\s?&,{}])["']?(?:[\w.-]*[_-])?(?:authorization|api[_ -]?key|token|secret|password|key)["']?\s*[:=]\s*)(?:\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:Bearer|Basic)[ \t]+)?[^\s,;&}\]]+)/gimu;
const cookie = /((?:^|[\s,{])["']?(?:set-cookie|cookie)["']?\s*[:=]\s*)[^\r\n]+/gimu;
const dump = /\b(?:request|response)\s+(?:headers|body)\s*[:=]|["']?(?:messages|prompt|input|headers|request_body)["']?\s*[:=]\s*[\[{"']/iu;
const genericKey = /\b(?:sk-[\w-]{10,}|AIza[\w-]{12,}|AQ\.[\w-]{20,})(?![\w-])/gu;

/** 只作内存匹配，兼顾服务商给出的 JSON 与 URL 中的相同凭据。 */
export function diagnosticSecrets(values: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    variants.add(value);
    variants.add(JSON.stringify(value).slice(1, -1));
    const encoded = new URLSearchParams({ key: value }).toString().slice(4);
    for (const candidate of [encoded, encoded.replaceAll("+", "%20")]) {
      variants.add(candidate);
      variants.add(candidate.replace(/%[0-9A-F]{2}/g, segment => segment.toLowerCase()));
    }
    // encodeURIComponent 与表单编码保留的标点不同。
    try {
      const component = encodeURIComponent(value);
      variants.add(component);
      variants.add(component.replace(/%[0-9A-F]{2}/g, segment => segment.toLowerCase()));
    } catch { /* 含未配对代理项时仍匹配原值与 JSON 形状。 */ }
  }
  return [...variants].sort((left, right) => right.length - left.length);
}

export function redactDiagnosticText(value: string, secrets: readonly string[], maxBytes = 2048): string | undefined {
  if (value.length > 65536 || dump.test(value)) return;
  let safe = value;
  for (const secret of secrets) if (secret) safe = safe.replaceAll(secret, mask);
  safe = safe.replace(cookie, `$1${mask}`).replace(credential, `$1${mask}`).replace(genericKey, mask)
    .replace(/\b(?:Bearer|Basic)[ \t]+[\w.%+\/=_-]+/giu, mask)
    .replace(/(\bhttps?:\/\/)[^/\s@]+@/giu, `$1${mask}@`)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ")
    .trim();
  if (!safe) return;
  const bytes = Buffer.from(safe);
  if (bytes.length <= maxBytes) return safe;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}
