import sys, os, re, json, time, urllib.request
sys.path.insert(0, 'tools')
import update_panini as u
raw = json.load(open(u.RAW)); col = {k: i for i, k in enumerate(raw['keys'])}
rows = {r[col['sku']]: r for r in raw['rows']}
x = u.get(u.SITEMAP); ent = {m.group(2): m.group(1) for m in re.finditer(r'/shp_esp_es/([^<"]+?-([a-z0-9]+)-es01)\.html', x)}
pre = lambda s: (re.match(r'[a-z]+', s) or [s])[0]
ours = {pre(s) for s in rows}
new = [s for s in ent if s not in rows and not s.startswith('bundle')]
new = [s for s in new if pre(s) in ours] + [s for s in new if pre(s) not in ours]
soon = [s for s, r in rows.items() if '2026-12-10' <= (u.iso(r[col['pdate']]) or '') <= '2027-03-30']
print('nuevas', len(new), 'pronto', len(soon)); print(' '.join(new))
for s in new[:9] + new[60:64] + new[-4:] + soon[:3]:
    time.sleep(4)
    slug = ent.get(s) or rows[s][col['slug']]
    req = urllib.request.Request(f'{u.BASE}/shp_esp_es/{slug}.html', headers={'User-Agent': u.UA, 'Accept-Language': 'es-ES,es;q=0.9'})
    try:
        r = urllib.request.urlopen(req, timeout=30); h = r.read().decode('utf-8', 'replace'); st = r.status; url = r.geturl(); srv = r.headers.get('server')
    except urllib.error.HTTPError as e:
        h = e.read().decode('utf-8', 'replace'); st = e.code; url = e.geturl(); srv = e.headers.get('server')
    t = re.search(r'<title[^>]*>([^<]*)', h)
    print(json.dumps({'sku': s, 'st': st, 'len': len(h), 'redir': url.split('/')[-1][:60] if slug not in url else '', 'srv': srv, 'title': t and t.group(1).strip()[:80], 'name': u.parse_page(h)['title'][:50], 'date': u.parse_page(h)['date'], 'fecha_en_html': 'pnn_release_date' in h, 'isbn': u.parse_page(h)['code'], 'captcha': bool(re.search('captcha|challenge|access denied|incapsula|cf-', h, re.I))}, ensure_ascii=False), flush=True)
