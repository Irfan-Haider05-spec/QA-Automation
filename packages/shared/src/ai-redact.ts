/**
 * Takes secrets and personal data out of a text before it goes to an AI provider. Each value
 * becomes a numbered placeholder, the same one every time, so the text still makes sense:
 * "log in as [EMAIL_1]". When in doubt it removes: a lost detail is cheaper than a leaked one.
 *
 * It finds values by their format, by the name in front of them, and by comparing with the secrets
 * VeriQ stores. It can't recognize a person's name or an address in free text.
 */
export type RedactedKind = "SECRET" | "EMAIL" | "PHONE" | "CARD" | "ID_NUMBER" | "IBAN" | "IP" | "PERSONAL";
export interface AiRedactor {
  redact(text: string): string;
  /** How many places were replaced, by kind */
  counts(): Partial<Record<RedactedKind, number>>;
}

/** Names whose value is hidden. No free prefix: "DB_PASSWORD" is found by its "PASSWORD". */
const SECRET_NAME = String.raw`(?:passw(?:or)?d|passphrase|passcode|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?key|authorization|cookie|session[_-]?id|credential|pin[_-]?code)[\w.-]{0,40}|(?<![a-z])(?:pass|otp)(?![a-z])`;
const PERSON_NAME = String.raw`(?:first|last|full|middle|father|mother|holder)[_-]?name|surname|date[_-]?of[_-]?birth|(?<![a-z])dob(?![a-z])|(?<!(?:email|mail|ip)[_-]?)address(?:[_-]?line)?[_-]?\d?|cnic|(?<![a-z])ssn(?![a-z])|national[_-]?id|passport(?:[_-]?(?:no|number))?|(?<![a-z])iban(?![a-z])|account[_-]?number`;
/** Values that say nothing: types, empty values, references to a variable, what is hidden already */
const HARMLESS = /^(?:string|number|boolean|bool|text|varchar|null|undefined|none|true|false|required|optional|any|unknown|object|await|new|async|function|z\.\w+|(?:req|this|body|config|process\.env)\.[\w.]+|\$\{.*|\$[A-Z_]+|\{\{.*|(?:(?:Bearer|Basic|Token)\s+)?\[[A-Z_]+_\d+\])$/i;

/** Formats that are always a credential */
const TOKENS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/g,
  /\b(?:sk|pk|rk)[-_](?:ant-|proj-|live[-_]|test[-_])?[A-Za-z0-9_-]{16,}/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abeoprs]-|xapp-|SG\.|whsec_|qak_|npm_|hf_|ya29\.|AIza|dop_v1_|shpat_)[A-Za-z0-9_.-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
];

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
};
/** A long string that looks random: hex, or mixed characters with several digits */
const looksRandom = (s: string) => /^[0-9a-f]+$/i.test(s) ? /\d/.test(s) && /[a-f]/i.test(s) : /[a-z]/.test(s) && /[A-Z]/.test(s) && (s.match(/\d/g)?.length ?? 0) >= 3;
const privateIp = (ip: string) => /^(?:0|10|127)\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^169\.254\.|^255\./.test(ip);

/** The ways a stored secret can be written in a text */
function spellings(value: string): string[] {
  const bytes = new TextEncoder().encode(value);
  return [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), btoa(String.fromCharCode(...bytes)).replace(/=+$/, "")];
}

/** @param known secrets VeriQ holds (test accounts' passwords, tokens): replaced wherever they appear */
export function aiRedactor(known: string[] = []): AiRedactor {
  const secrets = [...new Set(known.filter((v) => v.trim().length >= 4).flatMap(spellings))].sort((a, b) => b.length - a.length);
  const seen = new Map<string, string>(), numbers = new Map<RedactedKind, number>(), counts: Partial<Record<RedactedKind, number>> = {};
  const hide = (kind: RedactedKind, value: string) => {
    counts[kind] = (counts[kind] ?? 0) + 1;
    const key = `${kind}:${value}`;
    let label = seen.get(key);
    if (!label) {
      const n = (numbers.get(kind) ?? 0) + 1;
      numbers.set(kind, n); seen.set(key, label = `[${kind}_${n}]`);
    }
    return label;
  };
  const named = (kind: RedactedKind, name: string, text: string) => text
    // "password": "…", password: '…', password = "…"; also escaped, as JSON inside JSON
    .replace(new RegExp(String.raw`((?:${name})\\?["']?\s*[:=]\s*)(\\?["'\x60])((?:\\.|(?!\2)[^\\\n]){1,4000}?)(\2)`, "gi"), (all, before, q, value, end) => HARMLESS.test(value) ? all : `${before}${q}${hide(kind, value)}${end}`)
    // PASSWORD=…, password: …, ?token=…
    .replace(new RegExp(String.raw`((?:${name})["']?\s*[:=][ \t]*)((?:(?:Bearer|Basic|Token)[ \t]+)?[^\s"'\x60,;&<>(){}\\]{2,4000})`, "gi"), (all, before, value) => HARMLESS.test(value) ? all : `${before}${hide(kind, value)}`);

  return {
    counts: () => ({ ...counts }),
    redact(input) {
      let text = input;
      for (const s of secrets) text = text.split(s).reduce((out, part) => `${out}${hide("SECRET", s)}${part}`);
      for (const re of TOKENS) text = text.replace(re, (v) => hide("SECRET", v));
      text = text
        .replace(/(\b[a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/@:"'<>]{0,200}:[^\s/@"'<>]{1,500})@/gi, (_a, scheme, login) => `${scheme}${hide("SECRET", login)}@`)
        .replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/-]{8,}=*)/g, (_a, word, value) => `${word} ${hide("SECRET", value)}`);
      text = text
        .replace(/(<input\b[^>]{0,500}?\btype=["']?password\b[^>]{0,500}?\bvalue=["'])([^"'>]{1,500})/gi, (_a, before, value) => `${before}${hide("SECRET", value)}`)
        .replace(/(<[\w:-]{0,40}(?:passw(?:or)?d|secret|token)[\w-]{0,40}>)([^<]{1,2000})(?=<\/)/gi, (all, tag, value) => HARMLESS.test(value.trim()) ? all : `${tag}${hide("SECRET", value)}`);
      text = named("PERSONAL", PERSON_NAME, named("SECRET", SECRET_NAME, text));
      return text
        .replace(/\b[A-Za-z0-9._%+-]{1,64}(?:@|%40)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,5}\b/g, (v) => hide("EMAIL", v.toLowerCase()))
        .replace(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/g, (v) => /\d{6}/.test(v.replace(/ /g, "")) ? hide("IBAN", v) : v)
        .replace(/\b\d{5}-\d{7}-\d\b|\b\d{3}-\d{2}-\d{4}\b/g, (v) => hide("ID_NUMBER", v))
        .replace(/\b\d(?:[ -]?\d){12,18}\b/g, (v) => luhn(v.replace(/\D/g, "")) ? hide("CARD", v) : v)
        .replace(/(?<![\w.])(?:\+|00)\d(?:[ ().-]{0,2}\d){7,14}(?!\w)|(?<![\w.-])0\d{2,4}[ -]?\d{3,4}[ -]?\d{3,4}(?![\w-])|(?<![\w.])\(\d{3}\) ?\d{3}-\d{4}(?!\w)/g, (v) => hide("PHONE", v.replace(/\D/g, "")))
        .replace(/(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.])/g, (v) => privateIp(v) ? v : hide("IP", v))
        .replace(/(?<![\w:])(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}(?![\w:])/gi, (v) => hide("IP", v))
        .replace(/(?<![\w-])[A-Za-z0-9_+-]{32,}={0,2}(?![\w-])/g, (v) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v) || !looksRandom(v) ? v : hide("SECRET", v));
    },
  };
}
