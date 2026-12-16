// Strip invisible overrides and join breakers before testing or displaying text.
export const normalizeText = value => String(value ?? '').normalize('NFKC')
  .replace(/[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');

const bare = s => s.replace(/[ً-ٰٟـ]/g, '');
const fragments = /(?:^|[^\p{L}])(?:[ء-غف-ي][ \t]+){2,}[ء-غف-ي](?!\p{L})/u;
export function damaged(text) {
  const s = bare(normalizeText(text));
  return /[�\ue000-\uf8ff]|(?:[ØÙ][^\s]){2}/.test(s) || fragments.test(s)
    || /(?:^|\s)(?:[a-zA-Z]\s+){4,}[a-zA-Z]\b/.test(s);
}

export function arabicMeaning(text) {
  const t = bare(normalizeText(text));
  return /^[ء-غف-يٱ\s،؛()\/.!\-؟]+$/.test(t) && /[ء-غف-يٱ]{2}/.test(t)
    && !damaged(t) && !/([ء-ي])\1{2}|(?:^|\s)[ء-ي]\s+[ء-ي](?:\s|$)/.test(t);
}

const short = new Set('am an as at be by do go he if in is it me my no of on or so to up us we ox hi ok oh mr ms tv'.split(' '));
function plausible(w, ar, prose) {
  if (ar) return /^[ء-غف-يٱ]{2,25}$/.test(w) && !/(.)\1\1/.test(w);
  if (prose && /^[aAiI]$/.test(w)) return true;
  if (!/^[a-z]+(?:['-][a-z]+)*$/i.test(w) || w.length > 35) return false;
  if (w.length <= 2) return short.has(w.toLowerCase());
  return !/q[bcdfghjklmnpqrstvwxyz]/i.test(w) && /[aeiouy]/i.test(w) && !/(.)\1\1|[bcdfghjklmnpqrstvwxz]{6}|[aeiou]{5}/i.test(w)
    && !/[a-z][A-Z][a-z]?[A-Z]/.test(w);
}
const trimToken = s => s.replace(/^[.,?!:;،؛؟"'“”‘’«»()[\]{}•…\-–—]+|[.,?!:;،؛؟"'“”‘’«»()[\]{}•…\-–—]+$/g, '');
export function tokens(text, ar) {
  return normalizeText(text).replace(/’/g, "'").split(/[\s,،;؛/|:–—]+/)
    .map(s => trimToken(ar ? bare(s) : s)).filter(s => plausible(s, ar, false));
}

export function grammarText(data) {
  // Use line text to preserve logical RTL order when all words are clear.
  const lines = data.lines?.length ? data.lines : data.words?.length ? [data] :
    normalizeText(data.text).split(/\r?\n/).map(text => ({ text }));
  return lines.map(line => {
    const words = line.words || [];
    const confident = w => w.confidence >= 78;
    const raw = words.length && (!line.text || !words.every(confident))
      ? words.filter(confident).map(w => w.text).join(' ') : line.text;
    const txt = normalizeText(raw).trim();
    if (damaged(txt)) return '';
    const kept = txt.split(/\s+/).filter(part => {
      const w = bare(trimToken(part.replace(/’/g, "'")));
      return !w || /^[0-9٠-٩+%=]+$/.test(w) || /^[ء-ي]$/.test(w)
        || w.split(/[\/،,+=]/).every(x => plausible(x, /[ء-ي]/.test(x), true));
    }).join(' ');
    return /[a-zء-ي]{2}/i.test(kept) ? kept : '';
  }).filter(Boolean).join('\n');
}
