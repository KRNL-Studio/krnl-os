import json,sys
raw=sys.stdin.read().strip()
try: r=json.loads(raw)
except Exception: print('  RAW:',raw[:600]); raise SystemExit(1)
for n,s in r['phases'].items():
    ok = s['droppedPct']<=1.0 and s['worst']<=40 and s['starved']==0
    star = '  STARVED x%d'%s['starved'] if s['starved'] else ''
    print('  %-11s drop %5.1f%%  p95 %5.1fms  worst %6.1fms | cull avg %5.2f max %5.1fms | mounts %4d  %s%s'%(
        n,s['droppedPct'],s['p95'],s['worst'],s.get('cullAvg',0),s.get('cullMax',0),s.get('mounts',0),
        'PASS' if ok else 'FAIL', star))
print('  GATE:', 'PASS' if r['pass'] else 'FAIL')
