# Tomos de Panini que su tienda no nos ha servido (sala de espera de panini.es), a partir del listado de las
# librerías (tools/tl_panini.json, ver update_tl.py). En cuanto llega la ficha de Panini, manda ella: se
# reconoce por el ISBN. Las grapas no salen aquí, porque llevan ISSN y no ISBN.
import json, os, re

import build_ecc

HERE = os.path.dirname(os.path.abspath(__file__))
PREFIX = '979137'   # los ISBN de Panini desde 2025; en los anteriores faltan casi solo libros infantiles
SKIP = re.compile(r'c?at[aá]logo novedades|d[ií]a del c[oó]mic|\bday 20\d\d|comic-con|recirculaci[oó]n|nuevo precio|^reprint|logo dorado|'
                  r'\((sob\. )?alt\)|cuaderno|princesa perfecta|v[ií]stete|vesteix|en sonidos|amb sons|en movimiento|en moviment|'
                  r'a oscuras|a les fosques|^luz sobre|^llum sobre|pegatinas|colorea|pintar', re.I)
MARVEL = re.compile(r'marvel|spider|vengador|patrulla|iron man|thor\b|hulk|x-men|mutante|lobezno|castigador|daredevil|fant[aá]stic|'
                    r'veneno|masacre|caballero luna|motorista|muerte y otras|alpha flight|namor|conan|kane|escuadr[oó]n supremo|runaways|'
                    r'thunderbolts|guantelete|hormiga|destino de x|ultimate|defensores|capit[aá]n am', re.I)
DC = re.compile(r'batman|superman|wonder woman|\bjla\b|\bjsa\b|\bdc\b|flash|robin|green|titanes|gotham|joker|catwoman|zatanna|'
                r'hiedra|invisibles|dark nights|lobo\b|hitman|warlord|kamandi|liga de la justicia|sandman', re.I)


def add(series, extras, used, key, nice):
    """Añade a series y extras lo que falte. Devuelve cuántos."""
    path = os.path.join(HERE, 'tl_panini.json')
    if not os.path.exists(path):
        return 0
    tomos = {key(s['name']): s for s in series if 'issn' not in s and not s.get('unnumbered')}
    added = 0
    for isbn, b in sorted(json.load(open(path)).items()):
        if not isbn.startswith(PREFIX) or isbn in used or SKIP.search(b['t']):
            continue
        up = [c for c in b['t'] if c.isalpha()]
        title = nice(b['t']) if up and sum(c.isupper() for c in up) / len(up) >= 0.8 else b['t']
        title = re.sub(r'^Dc\b', 'DC', title)
        date = f"{b['d']}-01" if re.fullmatch(r'\d{4}-\d{2}', b.get('d') or '') else ''
        o = {k: v for k, v in (('cover', f'cg:{isbn[:7]}/{isbn[:12]}.gif'), ('price', b.get('p') if (b.get('p') or 0) < 200 else None), ('date', date), ('isbn', isbn)) if v}
        m = build_ecc.NUM_LOOSE.match(title)
        n = int(m.group(2)) if m else None
        s = tomos.get(key(m.group(1))) if m else None
        last = max(map(int, s['issues'])) if s else 0
        if s and str(n) not in s['issues'] and n <= last + 4:
            s['issues'][str(n)] = {**({'title': title} if key(title) not in (key(f"{s['name']} {n}"), key(f"{s['name']} {n:02d}")) else {}), **o}
            s['issues'] = dict(sorted(s['issues'].items(), key=lambda kv: int(kv[0])))
        else:
            o = {'title': title, **o, 'line': 'DC' if DC.search(title) and not re.search('marvel', title, re.I) else 'Marvel' if MARVEL.search(title) else 'Otros' if re.search('alien|star wars|predator', title, re.I) else 'Manga'}
            if o['line'] == 'Manga':
                o['type'] = 'manga'
            if s:
                o['line'] = s['line']
                if s['type'] == 'manga':
                    o['type'] = 'manga'
            extras.append(o)
        used.add(isbn)
        added += 1
    return added
