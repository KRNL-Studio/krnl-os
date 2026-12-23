import { FIELD } from './fieldFormat';
import type { Ink, Palette } from './ink';
import { HILLS, NOISE } from './noise';

/* The three drawings. Each is one fragment shader over the whole canvas, laid out in CSS pixels so it looks the same at every
   resolution. After changing one, draw the still pictures again (scripts/print-stills.ts): they come from these. */

export type Vec2 = readonly [number, number];

/** The mark, lit from its centre. The hero and the closing print. */
export type MarkValues = Omit<Palette, 'paper'> & {
  /** Seconds of drift. */
  time: number;
  /** Where the print sits on the canvas, and the point of the mark (in its own units) that sits there. */
  center: Vec2;
  focus: Vec2;
  /** CSS pixels for one unit of the mark. */
  zoom: number;
  /** The size of the halftone's cells. */
  cell: number;
  /** A finger on the glass: where it is, and how hard the ridges spread under it. */
  light: Vec2;
  lens: number;
  /** From scattered blocks (0) to the whole print (1). */
  reveal: number;
  /** How far a press and hold has got. */
  press: number;
  /** How far the light reaches, and how bright it is. */
  spread: number;
  heat: number;
  /** The dive into the point at the centre, from 0 to 1. */
  grow: number;
  /** Where the light fades out: from and to, down the page and up it. */
  floor: Vec2;
  top: Vec2;
};

/** One day over the hills. */
export type DayValues = Palette & {
  time: number;
  /** From the first message (0) to the last (1). */
  day: number;
  /** The sun, as a share of the width and the height. */
  sun: Vec2;
  cell: number;
};

/** Up to three people's prints on one sheet, one ink each. */
export type PeopleValues = Pick<Palette, 'ink' | 'paper'> & {
  two: Ink;
  three: Ink;
  /** From one person (0) to a team (1). */
  team: number;
  /** From nothing shared (0) to one project shared (1). */
  share: number;
  middle: Vec2;
  zoom: number;
  cell: number;
};

export type Values = { mark: MarkValues; day: DayValues; people: PeopleValues };
export type Drawing = keyof Values;

const float = (n: number) => (Number.isInteger(n) ? `${n}.` : String(n));

export const VERTEX = `#version 300 es
in vec2 p; void main(){ gl_Position=vec4(p,0.,1.); }`;

/* `noise` looks its random numbers up (noise.ts). `finer` does the smoothing itself, for what moves the ridges: a graphics card
   smooths in 256 steps, which is too coarse to push a line around by.
   `dots` is a classic 45 degree screen: round dots in the light, holes in the solid. Its edge is one device pixel wide, worked
   out by hand rather than with fwidth so it can be used inside a branch. */
export const COMMON = `#version 300 es
precision highp float;
uniform vec2 uRes; uniform float uDpr,uCell; uniform sampler2D uNoise;
out vec4 o;
float hash(vec2 p){ p=fract(p*vec2(123.34,456.21)); p+=dot(p,p+45.32); return fract(p.x*p.y); }
float noise(vec2 p){ vec2 i=floor(p),f=p-i; return textureLod(uNoise,(i+f*f*(3.-2.*f)+.5)/${float(NOISE)},0.).r; }
float at(ivec2 i){ return texelFetch(uNoise,i&${NOISE - 1},0).r; }
float finer(vec2 p){ ivec2 i=ivec2(floor(p)); vec2 f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(at(i),at(i+ivec2(1,0)),f.x),mix(at(i+ivec2(0,1)),at(i+ivec2(1,1)),f.x),f.y); }
float fbm(vec2 p){ return .5*noise(p)+.25*noise(p*2.03+17.1)+.125*noise(p*4.1209+51.813)+.0625*noise(p*8.365427+122.28039); }
float dots(vec2 px,float c,float v){
  if(v<=.002) return 0.;
  float k=6.28319/c;
  vec2 q=mat2(.70711,-.70711,.70711,.70711)*px*k;
  float s=.5+.25*(cos(q.x)+cos(q.y));
  vec2 e=abs(sin(q));
  float w=max(.35355*k/uDpr*max(e.x,e.y),.004)*.8;
  return smoothstep(s-w,s+w,v*1.04-.02);
}`;

const RIDGES = `
uniform sampler2D uDistance,uAlong;
const vec2 ORG=vec2(${FIELD.origin.map(float).join(',')}),SIZE=vec2(${FIELD.size.map(float).join(',')});`;

/* In order: the blocks that settle into place, the finger, the ridges and the rings past them, the heat, the ink, the work
   running along each ridge, and your own ridge, which is always lit and ends in the point everything comes back to. */
const MARK = `${RIDGES}
uniform vec3 uBg,uDeep,uInk,uHot,uChalk;
uniform vec2 uCenter,uFocus,uLight,uFloor,uTop;
uniform float uTime,uZoom,uReveal,uPress,uSpread,uHeat,uLens,uGrow;
void main(){
  vec2 px=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y)/uDpr;
  float c=uCell;
  vec2 cell=floor(px/(c*2.));
  float dc=length(px-uCenter)/uSpread;
  float at=clamp(uReveal*2.1-hash(cell)*.6-dc*.45,0.,1.); at=at*at*(3.-2.*at);
  vec2 jump=(vec2(hash(cell+7.1),hash(cell+3.7))-.5)*(1.-at)*vec2(1100.,760.);
  vec2 q=px+jump;
  vec2 l=q-uLight; float lr=length(l)/170.;
  float touch=exp(-lr*lr);
  q-=l*touch*uLens*.26;
  vec2 u=uFocus+(q-uCenter)/uZoom;
  vec2 m=(u-vec2(97.,117.))/vec2(99.,97.);
  float far=length(m);
  float calm=1.-smoothstep(0.,1.,uGrow*2.);
  vec2 w=vec2(finer(u*.022+uTime*.06),finer(u*.022+9.-uTime*.05))-.5;
  vec2 v=u+w*(3.+26.*smoothstep(.85,2.2,far))*calm;
  vec2 k=(v-ORG)/SIZE;
  float d=textureLod(uDistance,k,0.).r;
  vec4 inf=textureLod(uAlong,k,0.);
  float id=floor(inf.g*255./20.+.5),t=inf.r;
  float f2=length((v-vec2(97.,117.))/vec2(99.,97.));
  float ring=mix(d,(f2-1.)*98.+13.,smoothstep(.96,1.42,f2));
  float d2=abs(mod(ring+9.75,19.5)-9.75);
  float all=ring>12.&&f2>.93?mix(d,d2,smoothstep(.93,1.02,f2)):d;
  float dotd=length(u-vec2(100.,85.));
  bool you=id>7.5&&d<9.5;
  all=min(all,dotd-3.4);
  float gap=smoothstep(3.2,11.,all);
  float r=length(px-uCenter)/uSpread;
  float pull=.5+.5*sin(r*9.+uTime*1.15+fbm(u*.03)*3.);
  float n=fbm(u*.018+vec2(uTime*.05,-uTime*.07));
  float heat=1.62*exp(-r*r*2.3)+.3*exp(-r*1.25);
  heat*=.5+.72*n+.24*pull*smoothstep(.15,.9,r);
  heat+=touch*(.34+.5*uPress)*uLens;
  heat+=uPress*.75*exp(-r*r*.55);
  heat*=uHeat*(.25+.75*at)*smoothstep(0.,.12,uReveal);
  heat*=1.-smoothstep(uFloor.x,uFloor.y,px.y)*(1.-uPress*.4)*(1.-smoothstep(.02,.3,uGrow));
  float top=mix(smoothstep(uTop.x,uTop.y,px.y),1.,max(smoothstep(.02,.3,uGrow),uPress*.5));
  heat*=top;
  heat=mix(heat,1.35*exp(-pow(length(px-uCenter)/(uSpread*1.5),2.)),smoothstep(.05,.4,uGrow));
  float cov=clamp(gap*heat,0.,1.);
  vec3 tint=mix(uDeep,uInk,smoothstep(.04,.66,heat));
  tint=mix(tint,uHot,smoothstep(.7,1.15,heat));
  tint=mix(tint,uChalk*vec3(1.,.8,.6),.45*smoothstep(1.1,1.75,heat));
  float grain=.93+.12*hash(floor(px*1.5));
  vec3 col=mix(uBg,tint*grain,dots(px+jump,c,cov));
  float body=1.-smoothstep(3.6,6.2,d);
  float run=fract(t*1.35*(id<1.5&&id>.5?2.2:1.)+uTime*.11*(1.+.13*id)+id*.37);
  float pulse=smoothstep(.42,.9,run)*(1.-smoothstep(.88,1.,run)); pulse*=pulse;
  float fill=smoothstep(0.,.12,uPress*1.18-t*.95-.012*id);
  float line=body*max(pulse*.78*smoothstep(.1,.6,heat+.25),fill*uPress)*at;
  line*=1.-smoothstep(uFloor.x,uFloor.y,px.y)*(1.-uGrow);
  line*=top;
  if(!you) col=mix(col,uChalk,dots(px,c*.62,line*.9));
  float mine=(you?1.-smoothstep(4.6,7.6,d):0.);
  float end=1.-smoothstep(8.2,11.6,dotd);
  float shine=max(mine*(.62+.19*sin(t*9.+uTime*1.6)+.2*uPress),end*1.2);
  shine*=at*(1.-smoothstep(uFloor.x,uFloor.y,px.y)*(1.-smoothstep(0.,.25,uGrow)));
  shine=max(shine,1.3*(1.-smoothstep(9.7,10.4,dotd))*smoothstep(.45,.8,uGrow));
  col=mix(col,uChalk,dots(px,c*.8,clamp(shine,0.,1.)));
  o=vec4(col,1.);
}`;

/* Orange over the horizon, clouds in broken lines like the ridges, the sun, and five hills with the sun showing through the far
   ones as if the second ink went on top. A pixel is the sky or the nearest hill that covers it, and only on an edge also the next
   one, so nothing hidden is ever worked out. */
const DAY = `
uniform vec3 uBg,uDeep,uInk,uHot,uChalk,uPaper; uniform sampler2D uHills;
uniform float uTime,uDay; uniform vec2 uSun;
float dusk,disc;
vec3 hill(vec2 px,float x,float y,float fi,float below){
  float tone=mix(.2,.98,fi/4.)+.34*exp(-below*17.)-below*(1.35-fi*.24);
  tone+=.17*(fbm(vec2(x*9.+fi*3.,y*26.))-.5);
  tone=clamp(tone,mix(.05,.8,fi/4.),1.);
  vec3 base=mix(mix(uPaper,uChalk,.4),mix(uInk,uDeep,.35+fi*.16),smoothstep(.56,.9,uDay));
  vec3 lay=mix(base,mix(uBg,uBg*.55,dusk),dots(px,uCell*(.82+.06*fi),tone));
  return mix(lay,mix(uInk,uBg,.35+tone*.35),disc*(1.-smoothstep(1.,2.6,fi))*.8);
}
void main(){
  vec2 px=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y)/uDpr;
  vec2 size=uRes/uDpr; float x=(px.x-size.x*.5)/size.y,y=px.y/size.y;
  float c=uCell;
  vec2 s=px-uSun*size; float sr=length(s),R=size.y*.135;
  dusk=smoothstep(.52,.98,uDay);
  disc=smoothstep(R+.7,R-.7,sr);
  float along=clamp((x/${float(HILLS.across)}+.5)*${float(HILLS.points)}-.5,0.,${float(HILLS.points - 2)}); int i=int(along);
  float between=along-float(i);
  vec4 h=mix(texelFetch(uHills,ivec2(i,0),0),texelFetch(uHills,ivec2(i+1,0),0),between);
  float near=mix(texelFetch(uHills,ivec2(i,1),0).r,texelFetch(uHills,ivec2(i+1,1),0).r,between);
  vec4 b=y-h; float bn=y-near; const float E=.0012;
  float on=bn>=E?4.:b.w>=E?3.:b.z>=E?2.:b.y>=E?1.:b.x>=E?0.:-1.;
  float edge=on<4.&&bn>-E?4.:on<3.&&b.w>-E?3.:on<2.&&b.z>-E?2.:on<1.&&b.y>-E?1.:on<0.&&b.x>-E?0.:-1.;
  vec4 which=vec4(0,1,2,3);
  vec3 col;
  if(on<0.){
    float noon=1.-smoothstep(0.,.34,abs(uDay-.45)),dawn=1.-smoothstep(0.,.34,uDay);
    col=mix(uPaper,uBg,smoothstep(.55,.86,uDay));
    float lift=(y-.63)/(.24+.22*dusk);
    float drift=fbm(vec2(x*1.5+uTime*.012,y*5.));
    float glow=exp(-lift*lift)*(.42*dawn+.10*noon+.96*dusk)*(.65+.75*drift);
    glow+=(.16*dusk)*(1.-y);
    vec3 gcol=mix(uHot,mix(uDeep,uInk,smoothstep(.15,.7,glow)),dusk);
    col=mix(col,gcol,dots(px,c,clamp(glow,0.,1.)));
    float cl=smoothstep(.56,.8,fbm(vec2(x*2.2+uTime*.02+4.,y*13.)))*smoothstep(.62,.2,y);
    col=mix(col,mix(uBg,uDeep,dusk),dots(px,c*.8,cl*(.24-.05*dusk)));
    float past=max(sr-R,0.)/(R*1.1);
    float halo=exp(-past*past)*(.3+.45*dusk);
    col=mix(col,uHot,dots(px,c,halo*(1.-disc)));
    col=mix(col,uInk*(.94+.12*hash(floor(px*1.5))),disc);
  } else col=hill(px,x,y,on,on>3.5?bn:dot(b,vec4(equal(which,vec4(on)))));
  if(edge>=0.){
    float below=edge>3.5?bn:dot(b,vec4(equal(which,vec4(edge))));
    col=mix(col,hill(px,x,y,edge,below),smoothstep(-E,E,below));
  }
  o=vec4(col*(.965+.05*hash(floor(px*1.5))),1.);
}`;

/* Inks multiply where prints cross. Sharing one project lends one ridge, and only that one. */
const PEOPLE = `${RIDGES}
uniform vec3 uInk,uTwo,uThree,uPaper; uniform float uTeam,uShare,uZoom; uniform vec2 uMiddle;
float mark(vec2 px,vec2 at,float rot,float z,float seed,out float id){
  vec2 a=px-at; float cs=cos(rot),sn=sin(rot); a=mat2(cs,-sn,sn,cs)*a;
  vec2 u=vec2(97.,117.)+a/z; u+=(vec2(finer(u*.05+seed),finer(u*.05+seed+5.))-.5)*2.2;
  vec2 k=(u-ORG)/SIZE; float d=min(textureLod(uDistance,k,0.).r,length(u-vec2(100.,85.))-3.2);
  id=floor(textureLod(uAlong,k,0.).g*255./20.+.5);
  return 1.-smoothstep(4.6,8.4,d);
}
void main(){
  vec2 px=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y)/uDpr; float c=uCell;
  float wear=.82+.42*fbm(px*.013); float id;
  float gap=uZoom*132.;
  float open=max(uTeam,uShare);
  float a=mark(px,uMiddle+vec2(-gap*.36*open,0.),-.05*open,uZoom,1.,id);
  float b=mark(px,uMiddle+vec2(gap*.62-gap*.2*uTeam+(1.-open)*gap*3.,uZoom*(10.-20.*uTeam)),.3-.12*uTeam,uZoom*mix(.92,1.,uTeam),3.,id);
  float e=mark(px,uMiddle+vec2(gap*.04,uZoom*70.+(1.-uTeam)*gap*3.4),-.36,uZoom,6.,id);
  float lent=mark(px,uMiddle+vec2(gap*.62,uZoom*10.),.3,uZoom*.92,3.,id);
  float only=id>7.5?lent*uShare:0.;
  vec3 col=uPaper;
  float g=.95+.08*hash(floor(px*1.5));
  col*=mix(vec3(1.),uInk,dots(px,c,a*wear*.96));
  float bcov=b*wear*.94*(1.-only);
  vec2 px2=mat2(.966,-.259,.259,.966)*px;
  col*=mix(vec3(1.),uTwo,dots(px2,c,bcov));
  vec2 px3=mat2(.866,-.5,.5,.866)*px;
  col*=mix(vec3(1.),uThree,dots(px3,c,e*wear*.9));
  col=mix(col,uInk,dots(px,c,only));
  o=vec4(col*g,1.);
}`;

export const FRAGMENT: Record<Drawing, string> = { mark: COMMON + MARK, day: COMMON + DAY, people: COMMON + PEOPLE };
