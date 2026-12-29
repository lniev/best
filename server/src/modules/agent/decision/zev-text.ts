// Only project the current request and opted-in summaries. Strip sensitive
// spans before shortening, so the cut cannot split a recognizable credential.
export function zevText(value: string, apiKey: string, limit: number) {
  const text = value
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replaceAll(apiKey, ' ')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, ' ')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(
      /(?:[\w-]{1,48}_)?(?:authorization|cookie|password|passwd|secret|api[ _-]?key|(?:access[ _-]?|refresh[ _-]?)?token|user[ _-]?(?:id|name)|密码|密钥|令牌|验证码|身份证|用户名|姓名)["']?\s*(?:[:=是]|\bis\b)\s*[^\r\n]*/gi,
      ' ',
    )
    .replace(/\b(?:bearer|basic)\s+\S+/gi, ' ')
    .replace(/(?:[a-z]{2,20}:\/\/|www\.|[a-z]:\\|\/|~\/)\S+/gi, ' ')
    .replace(/[\w.%+-]{0,128}@[\w.-]+/g, ' ')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ)[\w.-]+/gi, ' ')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, ' ')
    .replace(/[\w-]{24,}/g, ' ')
    .replace(/\d{7,}X?/gi, ' ')
    .replace(/(?:\+?\d[ .()-]*){7,}X?/gi, ' ')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  const excerpt = Array.from(text).slice(0, limit).join('');
  return /\p{L}/u.test(excerpt) ? excerpt : '';
}
