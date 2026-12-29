# Huecos de las series de grapa de Panini (lo llama build_panini.py).
import re
from collections import Counter
from datetime import date, timedelta


def by_number(s):
    s['issues'] = dict(sorted(s['issues'].items(), key=lambda kv: int(kv[0])))


def untitled(series, extras, issn_from_ean, addon_num, issue_out, nice, key, taken):
    """Coloca en su serie las grapas con código pero sin número en el título. Las quita de extras."""
    by_issn = {}
    for s in series:
        if s.get('issn'):
            by_issn.setdefault(s['issn'], []).append(s)
    done = 0
    for p in sorted(extras, key=lambda p: (p['variant'], p['date'] or '')):
        issn = issn_from_ean(p['code'])
        a = addon_num(p['addon']) if p['addon'] and len(p['addon']) == 5 else None
        if a is None or p['variant'] or (issn, a) in taken:
            continue
        best = None
        for s in by_issn.get(issn, []):
            nums = sorted(map(int, s['issues']))
            if len(nums) < 2:
                continue
            off = Counter(i.get('a', int(n)) - int(n) for n, i in s['issues'].items() if not i.get('noa') and not i.get('issn')).most_common(1)
            n = a - (off[0][0] if off else 0)
            if str(n) in s['issues'] or not nums[0] < n <= nums[-1] + 1:
                continue
            # Detrás del último número solo si se llama igual y es de ahora: un especial no alarga una serie cerrada
            if n > nums[-1] and (key(p['title']) != key(s['name']) or (p['date'] or '') < (date.today() - timedelta(days=120)).isoformat()):
                continue
            # Las fechas tienen que cuadrar con las de los números de al lado
            near = [i.get('date') for m, i in s['issues'].items() if abs(int(m) - n) <= 2 and i.get('date')]
            if near and p['date'] and min(abs((date.fromisoformat(d) - date.fromisoformat(p['date'])).days) for d in near) > 100:
                continue
            best = (s, n)
            break
        if not best:
            continue
        s, n = best
        io = issue_out(s['name'], n, p, None)
        if key(p['title']) == key(s['name']):
            io.pop('title', None)
        elif 'title' in io:
            io['title'] = nice(p['title'])
        if a != n:
            io['a'] = a
        s['issues'][str(n)] = io
        by_number(s)
        taken[(issn, a)] = True
        extras.remove(p)
        done += 1
    return done


def holes(series, sku_of):
    """Números que faltan en medio de una serie en curso y que Panini ya no lista (agotados): si la referencia que les
    toca también falta (slos4084 es el 2 y slos4086 el 4), el cómic existe. Mismo formato que la cola."""
    out = {}
    for s in series:
        if not s.get('issn') or max((i.get('date') or '' for i in s['issues'].values()), default='') < '2026-01-01':   # fecha fija: así no desaparecen cuando la serie acabe
            continue
        refs = sorted(sku_of.get(id(s), []), key=lambda r: r[1])
        for (p1, k1, n1), (p2, k2, n2) in zip(refs, refs[1:]):
            if p1 == p2 and 1 < k2 - k1 == n2 - n1 <= 4:
                for j in range(1, k2 - k1):
                    if str(n1 + j) not in s['issues']:
                        out[f'{p1}{k1 + j:0{4 if k1 > 999 else 3}d}'] = ''
    return out


def queued(series, queue, sku_of):
    """Números anunciados cuya ficha aún no se ha podido leer: serie y número salen de la referencia (sabba021 sigue a
    sabba020) y la fecha, del ritmo de la serie. Llevan `approx` para que la app lo diga."""
    refs = {}
    for s in series:
        if s.get('issn'):
            for prefix, k, n in sku_of.get(id(s), []):
                refs.setdefault(prefix, []).append((k, n, s))
    done = 0
    for sku, slug in sorted(queue.items()):
        m = re.fullmatch(r'([a-z]+)(\d+)', sku)
        if not m or m.group(1) not in refs:
            continue
        k = int(m.group(2))
        below = [r for r in refs[m.group(1)] if r[0] < k]
        if not below:
            continue
        k0, n0, s = max(below, key=lambda r: r[0])
        n = n0 + k - k0
        num = re.search(r'-(\d+)-' + sku, slug)
        if k - k0 > 6 or str(n) in s['issues'] or (num and int(num.group(1)) != n):
            continue
        dated = sorted((int(x), i) for x, i in s['issues'].items() if i.get('date') and not i.get('approx'))
        prev = [(x, i) for x, i in dated if x < n]
        nxt = [(x, i) for x, i in dated if x > n]
        if len(prev) < 2 or not nxt and (date.today() - date.fromisoformat(prev[-1][1]['date'])).days > 200:
            continue   # serie parada: podría ser un volumen nuevo
        d = lambda i: date.fromisoformat(i['date'])
        tail = prev[-5:]
        gaps = sorted((d(b) - d(a)).days / (x2 - x1) for (x1, a), (x2, b) in zip(tail, tail[1:]))
        step = min(70, max(14, gaps[len(gaps) // 2]))
        est = d(prev[-1][1]) + timedelta(days=round(step * (n - prev[-1][0])))
        if nxt and est >= d(nxt[0][1]):
            est = d(prev[-1][1]) + (d(nxt[0][1]) - d(prev[-1][1])) / 2
        io = {'date': est.isoformat(), 'approx': True}
        last = prev[-1][1]
        if last.get('price'):
            io['price'] = last['price']
        off = last.get('a', prev[-1][0]) - prev[-1][0]
        if off:
            io['a'] = n + off
        # Panini nombra la portada con la referencia, el código y el suplemento
        c = re.match(r'(./.)/[a-z]+\d+_(977\d{10})\d{5}\.jpg$', last.get('cover') or '')
        if c:
            io['cover'] = f'{c.group(1)}/{sku}_{c.group(2)}{n + off:05d}.jpg'
        s['issues'][str(n)] = io
        by_number(s)
        done += 1
    return done
