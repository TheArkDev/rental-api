// Normalises Kenyan numbers to 2547XXXXXXXX / 2541XXXXXXXX (Daraja format).
export function normalizeKePhone(input: string): string | null {
  let p = input.replace(/[\s\-()]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  if (/^0[17]\d{8}$/.test(p)) p = '254' + p.slice(1);
  else if (/^[17]\d{8}$/.test(p)) p = '254' + p;
  return /^254[17]\d{8}$/.test(p) ? p : null;
}
