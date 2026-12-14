#!/usr/bin/env python3
"""Regenerates docs/API.md by scanning src/index.ts and src/routes/*.ts. Run from the project root: python3 docs/gen_api_docs.py"""
import re
idx = open('src/index.ts').read()
imports = dict(re.findall(r"import (\w+) from '\./routes/(\w+)'", idx))
mounts = re.findall(r"app\.route\('([^']+)',\s*(\w+)\)", idx)
GUARDS = {'staffGuard': 'landlord/manager (caretaker: read-only)', 'fullStaffGuard': 'landlord/manager', 'caretakerGuard': 'landlord/manager/caretaker', 'anyMemberGuard': 'any member incl. caretaker', 'staffGuard_': '', 'ownerGuard': 'landlord', 'tenantGuard': 'tenant', 'memberGuard': 'any member', 'requireAuth': 'any signed-in user'}
PUBLIC_AUTH = {'/register', '/login', '/refresh', '/logout', '/forgot-password', '/reset-password', '/reset-with-code'}
rows = []
for prefix, var in mounts:
    f = imports[var]
    src = open(f'src/routes/{f}.ts').read()
    m = re.search(r"\b(\w+)\.use\('\*',\s*(\w+)\)", src)
    default = GUARDS.get(m.group(2), '') if m else ''
    for mm in re.finditer(r"\b(?:r|auth)\.(get|post|put|patch|delete)\(\s*'([^']*)'(?:\s*,\s*(staffGuard|fullStaffGuard|caretakerGuard|ownerGuard|requireAuth))?", src):
        meth, path, g = mm.groups()
        guard = GUARDS.get(g) if g else (default or 'public')
        if f == 'auth': guard = 'public' if path in PUBLIC_AUTH else 'any signed-in user'
        if f == 'organizations': guard = GUARDS.get(g or 'staffGuard')
        pre = src[:mm.start()].rstrip().split('\n')[-1].strip()
        desc = re.sub(r"^(GET|POST|PUT|PATCH|DELETE)\s+\S+\s*[:—-]*\s*", '', pre.lstrip('/ ').strip()) if pre.startswith('//') else ''
        rows.append((prefix, meth.upper(), prefix + ('' if path == '/' else path), guard, desc))
out = ['# API reference', '', 'Generated from `src/routes/*` by `docs/gen_api_docs.py`, so it matches the code. Base URL: your Worker (`http://localhost:8787` in dev).', '',
       'All responses are `{ "data": ... }` (lists may add `paging`, notifications add `unread`); errors are `{ "error": { "code", "message", "details"? } }`.',
       'Money is **whole KES** (e.g. `1500.5`). Dates are `YYYY-MM-DD`, timestamps ISO-8601 UTC.',
       'Authenticated calls send `Authorization: Bearer <accessToken>`. **POST/PUT/PATCH must send `Content-Type: application/json` and a JSON body (use `{}` when there are no fields).**',
       'File upload (`POST /api/files`) is `multipart/form-data` with a `file` field.', '']
cur = None
for prefix, meth, full, guard, desc in rows:
    if prefix != cur:
        out += ['', f'## `{prefix}`', '', '| Method | Path | Access | Notes |', '|---|---|---|---|']; cur = prefix
    out.append(f'| {meth} | `{full}` | {guard} | {desc.replace("|", "/")} |')
open('docs/API.md', 'w').write('\n'.join(out) + '\n')
print(len(rows), 'routes documented')
