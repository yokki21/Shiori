#!/usr/bin/env python3
"""Cuántas fichas ha ganado cada editorial en esta pasada, comparado con lo último guardado en git.

Sale en el resumen de la tarea de GitHub y avisa de las que llevan más de 5 semanas sin nada nuevo o han perdido
fichas: así se ve si una fuente ha dejado de funcionar, aunque la tarea salga en verde.
"""
import json, os, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, 'sources_state.json')
BIG = {'panini', 'planeta', 'norma', 'ivrea', 'tl_panini', 'tl_distrito', 'tl_milkyway'}   # las que publican cada mes (ECC cerró en 2025-2026)


def count(f):
    j = json.load(open(os.path.join(HERE, f)))
    if isinstance(j, dict) and 'rows' in j:
        return len(j['rows'])
    if isinstance(j, dict) and len(j) < 10:   # Ivrea: varias listas en el mismo fichero
        return sum(len(v) for v in j.values() if hasattr(v, '__len__'))
    return len(j)


state = json.load(open(STATE)) if os.path.exists(STATE) else {}
today = time.strftime('%Y-%m-%d')
lines = ['| Fuente | Fichas | Nuevas | Último cambio |', '|---|---|---|---|']
for f in sorted(os.listdir(HERE)):
    if not (f.endswith('_raw.json') or f.startswith('tl_')) or not f.endswith('.json') or f == 'tl_probe.json':
        continue
    name = f.replace('_raw.json', '').replace('.json', '')
    n, old = count(f), state.get(name)
    if not old or n != old['n']:
        state[name] = {'n': n, 'since': today}
    diff = n - old['n'] if old else 0
    since = state[name]['since']
    lines.append(f'| {name} | {n} | {diff:+d} | {since} |')
    weeks = (time.time() - time.mktime(time.strptime(since, '%Y-%m-%d'))) / 604800
    if diff < 0:
        print(f'::warning::{name} ha perdido {-diff} fichas')
    if name in BIG and weeks > 5:
        print(f'::warning::{name} lleva {int(weeks)} semanas sin nada nuevo: puede que su web haya cambiado')
json.dump(state, open(STATE, 'w'), ensure_ascii=False, indent=0, sort_keys=True)
out = '\n'.join(lines) + '\n'
print(out)
if os.environ.get('GITHUB_STEP_SUMMARY'):
    open(os.environ['GITHUB_STEP_SUMMARY'], 'a').write('### Fuentes del catálogo\n\n' + out)
