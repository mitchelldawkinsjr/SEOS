#!/usr/bin/env python3
"""Offline fixed-workload sensitivity; illustrative rates only; no API calls."""
import argparse, csv, json
from pathlib import Path
from decimal import Decimal as D
ROOT = Path(__file__).resolve().parents[1]

def cost(i,o,h,w,r):
    if min(h,w)<0 or h+w>1: raise ValueError('invalid shares')
    return (i*((1-h-w)*r[0]+h*r[1]+w*r[2])+o*r[3])/D(1000000)

def main():
    p=argparse.ArgumentParser();p.add_argument('--output',default=str(ROOT/'fixtures/scenario-output.csv'));p.add_argument('--rates',nargs=4,default=['0.50','0.02','0.625','2.00'],help='USD per million uncached, read, write, output; illustrative defaults');a=p.parse_args()
    b=json.loads((ROOT/'fixtures/baseline.json').read_text()); i=D(b['uncachedInput']+b['cacheWrite']+b['cacheRead']);o=D(b['output']);h=D(b['cacheRead'])/i;w=D(b['cacheWrite'])/i;r=list(map(D,a.rates)); assert min(r)>=0
    with open(a.output,'w',newline='') as f:
        wr=csv.writer(f);wr.writerow(['scenario','input_scale','input_hit_ratio','write_share','input_tokens','output_tokens','illustrative_usd','rate_uncached','rate_read','rate_write','rate_output'])
        for name,hh,ww in [('observed_mix',h,w),('90pct',D('.9'),w),('80pct',D('.8'),w),('50pct',D('.5'),w),('cold_no_write',D(0),D(0)),('cold_all_write',D(0),D(1))]:
            for scale in (D(1),D('.8'),D('.6')):
                wr.writerow([name,str(scale),f'{hh:.8f}',f'{ww:.8f}',int(i*scale),int(o),f'{cost(i*scale,o,hh,ww,r):.4f}',*map(str,r)])
if __name__=='__main__': main()
