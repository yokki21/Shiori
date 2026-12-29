import sys, urllib.request
sys.path.insert(0, 'tools')
import update_panini as u
x=u.get(u.BASE+'/robots.txt'); print('ROBOTS', x[:3000])
for s in ['Aliens Omnibus']:
    req = urllib.request.Request(u.BASE + '/shp_esp_es/' + sys.argv[1], headers={'User-Agent': u.UA, 'Accept-Language': 'es-ES,es;q=0.9'})
    r = urllib.request.urlopen(req, timeout=30); print(r.status, r.headers); print(r.read().decode())
print('FIN')
