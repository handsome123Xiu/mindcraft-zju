from pathlib import Path
import matplotlib as mpl
mpl.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle,Circle
p=Path(__file__).parent
rows=[[v.strip() for v in l.strip('|').split('|')] for l in (p/'十种范式评测汇总.md').read_text(encoding='utf8').splitlines() if l.startswith('|')][2:]
data=[]
for i in range(0,len(rows),8):
 r=rows[i:i+8]; vals=[float(t[5]) for t in r[:6]]; m=float(r[6][5]); n=sum(t[-1]=='成功' for t in r[:6]);print(r[0][0],round(sum(vals)/6,3),m,n);assert r[7][-1]==f'{n}/6';data.append((m,r[0][0],vals,n,[t[-1]=='成功' for t in r[:6]]))
mpl.rcParams.update({'pdf.fonttype':42,'svg.fonttype':'none','font.family':'DejaVu Sans'})
f=plt.figure(figsize=(7,3.1));a=f.add_axes([0,0,1,1],xlim=(0,504),ylim=(223.2,0));a.axis('off');ink='#162839';teal='#007568'
def text(x,y,s,size=8,b=False,c=ink,h='center'):a.text(x,y,s,fontsize=size,weight='bold' if b else 'normal',color=c,ha=h,va='center')
def box(x,y,w,h,c):a.add_patch(Rectangle((x,y),w,h,color=c,lw=0))
text(4,29,'Paradigm',8,True,h='left');text(168,10,'(a) Composite score by task',9,True);text(338,10,'(b) Mean score',9,True);text(451,10,'(c) Task success',9,True)
for j in range(6):text(83+34*j,29,f'T0{j+1}',8,True)
for k in range(5):
 x=283+k*26;text(x,29,str(25*k),7.5);box(x,39,.45,180,'#cbd4db')
for j in range(6):text(409+j*10,29,str(j+1),7.5)
text(483,29,'Total',7.5)
for i,(m,g,v,n,ok) in enumerate(sorted(data,reverse=True)):
 y=48+i*18;text(60,y,g,8.1,h='right');
 for j,z in enumerate(v):
  x=83+j*34;box(x-16.5,y-8.5,33,17,plt.cm.Blues(.035+.925*z/100));text(x,y,f'{z:.2f}',7.6,False,'white' if z>=62 else ink)
 box(283,y-4,1.04*m,8,'#306799');text(287+1.04*m,y,f'{m:.2f}',7.6,i==0,h='left')
 for j in range(6):a.add_patch(Circle((409+j*10,y),3.35,facecolor=teal if ok[j] else 'white',edgecolor=teal if ok[j] else '#9aaab4',lw=.7))
 text(483,y,f'{n}/6',8,n==6)
for ext in ('pdf','svg','png'):f.savefig(p/('paradigms.'+ext),dpi=600)
f.savefig(p/'paradigms_preview.png',dpi=150)

