import type { Ink } from '../ink';
import { COMMON, type Vec2 } from '../shaders';
import { HALF } from './field';

/* The app's print: any drawing, lit from its middle, changing into the next one. It is one full-window pass, so everything a page
   can ask for is a number here. In order: the blocks that settle into place, the finger, the change of shape, the ridges and their
   echoes, the heat and where it is held back, the ink, the light running round the echoes, and the lit figure itself. */

export type Look = {
  bg: Ink;
  /** The ink where the light is weakest, everywhere else, and where it is strongest. */
  deep: Ink;
  ink: Ink;
  hot: Ink;
  /** The drawing itself. */
  figure: Ink;
};

export type PressValues = Look & {
  /** Seconds of drift. */
  time: number;
  cell: number;
  /** The two layers of the field being mixed, and how far. */
  a: number;
  b: number;
  mix: number;
  /** The middle of the drawing in CSS pixels, how many of them one unit takes, and how far the light reaches. */
  center: Vec2;
  zoom: number;
  spread: number;
  reveal: number;
  light: Vec2;
  lens: number;
  heat: number;
  /** The drawing is turned by this angle: its cosine and its sine. */
  turn: Vec2;
  /** Where the print is whole. Across, it begins between the first two and ends between the last two. Down, it ends between the two. */
  across: readonly [number, number, number, number];
  down: Vec2;
  /** How far it is held back outside that. */
  knock: number;
  /** How far the print sinks into the ground, and how much of that the whole part is spared. */
  hush: number;
  bright: number;
  /** Where the lamps are, and how bright. */
  lamp0: readonly [number, number, number];
  lamp1: readonly [number, number, number];
  lamp2: readonly [number, number, number];
};

/** The grain of the ground begins again after this many CSS pixels, across and down, so that a small piece of it can stand for the rest
 *  (rest.ts). It has a number for every two thirds of one. */
export const REPEATS = 128;

export const PRESS = `${COMMON}
precision highp sampler2DArray;
uniform sampler2DArray uField;
uniform float uTime,uA,uB,uMix,uZoom,uSpread,uReveal,uLens,uHeat,uKnock,uHush,uBright;
uniform vec2 uCenter,uLight,uTurn,uDown;
uniform vec4 uAcross;
uniform vec3 uBg,uDeep,uInk,uHot,uFigure,uLamp0,uLamp1,uLamp2;
float cloud(vec2 p){ return .5*noise(p)+.25*noise(p*2.03+17.1)+.125*noise(p*4.1209+51.813); }
float lamp(vec2 p,vec3 s){ vec2 d=p-s.xy; return s.z*exp(-dot(d,d)/6400.); }
void main(){
  vec2 px=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y)/uDpr;
  float c=uCell;
  vec2 cell=floor(px/(c*2.));
  float h=hash(cell),dc=length(px-uCenter)/uSpread;
  float at=clamp(uReveal*2.1-h*.6-dc*.45,0.,1.); at=at*at*(3.-2.*at);
  vec2 q=px+(vec2(hash(cell+7.1),hash(cell+3.7))-.5)*(1.-at)*vec2(1100.,760.);
  vec2 l=q-uLight; float touch=exp(-dot(l,l)/28900.)*uLens; q-=l*touch*.26;
  float t=clamp(uMix*1.7-dc*.5-h*.1,0.,1.); t=t*t*(3.-2.*t);
  float swim=t*(1.-t)*4.;
  vec2 u=mat2(uTurn.x,-uTurn.y,uTurn.y,uTurn.x)*(q-uCenter)/uZoom; float r=length(u)/100.;
  vec2 w=vec2(finer(u*.022+uTime*.06),finer(u*.022+9.-uTime*.05))-.5;
  vec2 v=u+w*(2.5+26.*smoothstep(1.,2.4,r)+34.*swim);
  vec2 k=v/${2 * HALF}.+.5;
  vec2 f=mix(textureLod(uField,vec3(k,uA),0.).rg,textureLod(uField,vec3(k,uB),0.).rg,t);
  float rr=length(v)/100.;
  float ring=mix(f.r,(rr-1.)*98.+22.,smoothstep(1.35,2.1,rr));
  float line=abs(mod(ring+9.75,19.5)-9.75);
  float figure=smoothstep(.35,.65,f.g)*(1.-smoothstep(5.2,8.,f.r));
  float gap=smoothstep(3.,10.5,line);
  float pull=.5+.5*sin(dc*9.+uTime*1.1+cloud(u*.03)*3.),n=cloud(u*.018+vec2(uTime*.05,-uTime*.07));
  float heat=1.55*exp(-dc*dc*2.2)+.3*exp(-dc*1.25);
  heat*=.55+.66*n+.22*pull*smoothstep(.15,.9,dc);
  heat+=touch*.42+.5*(lamp(px,uLamp0)+lamp(px,uLamp1)+lamp(px,uLamp2))+swim*.22*exp(-dc*1.6);
  heat*=uHeat*(.25+.75*at)*smoothstep(0.,.12,uReveal);
  float whole=smoothstep(uAcross.x,uAcross.y,px.x)*(1.-smoothstep(uAcross.z,uAcross.w,px.x))*(1.-smoothstep(uDown.x,uDown.y,px.y));
  float keep=1.-uKnock*(1.-whole);
  heat*=keep;
  vec3 tint=mix(uDeep,uInk,smoothstep(.04,.6,heat)); tint=mix(tint,uHot,smoothstep(.72,1.25,heat));
  float grain=hash(floor(px*1.5));
  vec3 col=mix(uBg*(.985+.03*hash(mod(floor(px*1.5),${REPEATS * 1.5}.)+3.)),tint*(.95+.09*grain),dots(px,c,clamp(gap*heat,0.,1.)));
  float run=keep*pow(.5+.5*sin(atan(v.y,v.x)*2.+floor((ring+9.75)/19.5)*2.4-uTime*.8),14.)*(1.-smoothstep(2.,5.,line))*smoothstep(12.,22.,ring)*exp(-dc*2.2);
  col=mix(col,uFigure,dots(px,c*.62,run*.8*at*(1.-swim)));
  float shine=figure*at*(.8+.2*sin(f.r+u.x*.05+uTime*1.6))*(1.-.35*swim)*keep;
  col=mix(col,uFigure,dots(px,c*.8,clamp(shine*1.1,0.,1.)));
  o=vec4(mix(col,uBg,uHush*(1.-uBright*dots(px,c,whole))),1.);
}`;
