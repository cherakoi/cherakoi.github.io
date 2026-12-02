import {createDemoCube,getSpectrum,sumMap,windowMap,chooseAmplitudes} from './cube.js';
import {readXrfFile} from './io.js';
import {SpectralAudio} from './audio.js';
import {HandTracker,drawHandSkeleton} from './hands.js';
import {t,applyI18n,setLang,getLang} from './i18n.js';

const el=id=>document.getElementById(id);
const map=el('map'),ctx=map.getContext('2d');
const spectrum=el('spectrum'),specCtx=spectrum.getContext('2d');
const audio=new SpectralAudio();
let cube=null,heatmap=null,fit=null,tracker=null,hands={left:null,right:null};
let currentPixel=null,audioReady=false;
let selectedBin=null;               // shared by render/renderMap/spectrum (mono line)
let mapSumsTotal=null,baseEnergy=null;
let xform={rot:0,fh:false,fv:false}; // rot: 90° CW steps; fh/fv: mirror the view

function message(text,isError=false) {el('message').textContent=text;el('message').classList.toggle('error',isError);}
function options() {return {threshold:+el('threshold').value,maxVoices:+el('voices').value,volume:+el('volume').value/100,peakWindow:el('peak-mode').checked?Math.max(0,Math.floor(+el('peak-window').value||0)):null};}
function frequencyRange(){return [+el('freq-min').value,+el('freq-max').value];}
function showMetadata(name) {
  const {width,height,channels,sourceChannels,energy,mask,meta}=cube;
  el('file-name').textContent=name;
  el('shape').textContent=`${height} × ${width} × ${sourceChannels} → ${channels}`;
  const valid=mask?mask.reduce((a,b)=>a+(b?1:0),0):null;
  el('map-meta').textContent=`${width}×${height} pixels / ${channels} bins${valid!==null?` / ${valid.toLocaleString(getLang()==='en'?'en-GB':'it-IT')} ${t('validSuffix')}`:''}`;
  const src=meta?.energySource==='energy_table'?t('srcEnergyTable')
    :meta?.energySource==='calibration'?t('srcCalibration')
    :meta?.energySource==='energy_axis'?t('srcEnergyAxis')
    :meta?.energySource==='energy_npy'?t('srcEnergyNpy'):null;
  el('calibration').textContent=energy?`${energy[0].toFixed(3)} – ${energy.at(-1).toFixed(3)} keV${src?` · ${src}`:''}`:t('calUncal');
  el('voices').max=channels;
  if (+el('voices').value>channels)el('voices').value=channels;
  el('voices-value').textContent=el('voices').value;
}

// 256-entry colormap LUTs. terreic and grey are exact; viridis and inferno are
// linear interpolations of the classic matplotlib stop sets (visually
// equivalent, not the exact 256-entry tables).
function lutFromStops(stops){
  const lut=new Uint8Array(768),n=stops.length;
  for(let i=0;i<256;i++){const t=i/255*(n-1),k=Math.min(n-2,t|0),f=t-k;
    for(let c=0;c<3;c++)lut[i*3+c]=Math.round(stops[k][c]+(stops[k+1][c]-stops[k][c])*f);}
  return lut;
}
const COLORMAPS={
  terreic:(()=>{const lut=new Uint8Array(768);for(let v=0;v<256;v++){lut[v*3]=Math.round(v*.79);lut[v*3+1]=Math.round(v*.93);lut[v*3+2]=v;}return lut;})(),
  grey:(()=>{const lut=new Uint8Array(768);for(let v=0;v<256;v++)lut.fill(v,v*3,v*3+3);return lut;})(),
  viridis:lutFromStops([[68,1,84],[72,40,120],[62,74,137],[49,104,142],[38,130,142],[33,145,140],[53,183,121],[110,206,88],[181,222,43],[253,231,37]]),
  inferno:lutFromStops([[0,0,4],[66,10,104],[147,38,103],[221,81,58],[252,253,191]])
};
let mapSums=null,mapScale=1;
function displaySize(){return cube?(xform.rot%2?{w:cube.height,h:cube.width}:{w:cube.width,h:cube.height}):null;}
// Display pixel (i,j) -> cube (row y, col x). Flips act on what the user sees
// (so they commute with rotation exactly like flipping the picture).
function dispToCube(i,j) {
  const {width:w,height:h}=cube;
  const Hd=xform.rot%2?w:h,Wd=xform.rot%2?h:w;
  if(xform.fv)i=Hd-1-i;
  if(xform.fh)j=Wd-1-j;
  switch(xform.rot){
    case 0:return {x:j,y:i};
    case 1:return {x:i,y:h-1-j};
    case 2:return {x:w-1-j,y:h-1-i};
    default:return {x:w-1-i,y:j};
  }
}
function setMapSums(sums) {
  mapSums=sums;
  let max=0;for(const n of sums)max=Math.max(max,n);
  mapScale=Math.log1p(max)||1;
  buildHeatmap(el('colormap').value);
}
function buildHeatmap(name){
  if(!mapSums)return;
  const lut=COLORMAPS[name]||COLORMAPS.terreic;
  const {w:dw,h:dh}=displaySize();
  const pix=heatmap.getContext('2d').createImageData(dw,dh);
  for(let i=0;i<dh;i++)for(let j=0;j<dw;j++){
    const {x:c,y:r}=dispToCube(i,j);
    const u=Math.min(255,Math.round(255*Math.pow(Math.log1p(mapSums[r*cube.width+c])/mapScale,1.2)));
    const p=(i*dw+j)*4;
    pix.data[p]=lut[u*3];pix.data[p+1]=lut[u*3+1];pix.data[p+2]=lut[u*3+2];pix.data[p+3]=255;
  }
  heatmap.getContext('2d').putImageData(pix,0,0);
}
function loadCube(nextCube,name){
  audio.silence();cube=nextCube;hands={left:null,right:null};currentPixel=null;
  xform={rot:0,fh:false,fv:false};
  baseEnergy=cube.energy;
  el('cal-m').value='';el('cal-q').value='';
  el('fixed-bin-value').max=cube.channels-1;
  const {w,h}=displaySize();
  heatmap=document.createElement('canvas');heatmap.width=w;heatmap.height=h;
  mapSumsTotal=sumMap(cube);
  setMapSums(mapSumsTotal);
  let maxCount=0;for(const n of cube.data)maxCount=Math.max(maxCount,n);
  const thresholdMax=Math.max(100,Math.ceil(maxCount));
  el('threshold').max=thresholdMax;el('threshold').step=Math.max(1,Math.ceil(thresholdMax/500));
  if(+el('threshold').value>thresholdMax)el('threshold').value=thresholdMax;
  el('threshold-value').textContent=el('threshold').value;
  showMetadata(name);
  el('camera-start').disabled=false;el('audio-start').disabled=false;
  if(audioReady)audio.configure(cube,...frequencyRange());
  render();
  message(t('loaded',name));
}

function imageFit() {
  if(!cube)return null;
  // Preserve square pixels and letterboxing: never sample from the canvas RGB.
  const {w:dw,h:dh}=displaySize();
  const k=Math.min((map.width-56)/dw,(map.height-40)/dh);
  const w=k*dw,h=k*dh;
  return {x:(map.width-w)/2,y:(map.height-h)/2,w,h};
}
function pixelAt(displayPoint) {
  if(!displayPoint||!fit||!cube)return null;
  const px=displayPoint.x*map.width,py=displayPoint.y*map.height;
  if(px<fit.x||px>=fit.x+fit.w||py<fit.y||py>=fit.y+fit.h)return null;
  const {w:dw,h:dh}=displaySize();
  const i=Math.min(dh-1,Math.floor((py-fit.y)/fit.h*dh));
  const j=Math.min(dw-1,Math.floor((px-fit.x)/fit.w*dw));
  return dispToCube(i,j);
}
function leftBin(point){
  if(!point)return null;
  // Frequency axis spans the (letterboxed) data image, not the full canvas:
  // top of image = highest bin, bottom = bin 0. Outside clamps to the ends.
  const py=point.y*map.height;
  const t=fit?Math.max(0,Math.min(1,(py-fit.y)/fit.h)):1-point.y;
  return Math.max(0,Math.min(cube.channels-1,Math.floor((1-t)*cube.channels)));
}

function drawMarker(point,color,label) {
  if(!point)return;
  const x=point.x*map.width,y=point.y*map.height;
  if(x<0||x>map.width||y<0||y>map.height)return;
  ctx.strokeStyle=color;ctx.lineWidth=2;ctx.beginPath();ctx.arc(x,y,12,0,Math.PI*2);ctx.stroke();
  ctx.beginPath();ctx.moveTo(x-18,y);ctx.lineTo(x+18,y);ctx.moveTo(x,y-18);ctx.lineTo(x,y+18);ctx.stroke();
  ctx.font='bold 13px sans-serif';ctx.fillStyle=color;ctx.fillText(label,x+18,y-14);
}
function renderMap() {
  ctx.fillStyle='#101820';ctx.fillRect(0,0,map.width,map.height);
  if(!cube){
    ctx.strokeStyle='#284252';ctx.lineWidth=1;
    for(let x=40;x<map.width;x+=40){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,map.height);ctx.stroke();}
    for(let y=40;y<map.height;y+=40){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(map.width,y);ctx.stroke();}
    ctx.font='19px sans-serif';ctx.fillStyle='#7495a5';ctx.textAlign='center';ctx.fillText(t('canvasEmpty'),map.width/2,map.height/2);ctx.textAlign='start';return;
  }
  fit=imageFit();
  ctx.imageSmoothingEnabled=false;
  ctx.drawImage(heatmap,fit.x,fit.y,fit.w,fit.h);
  ctx.strokeStyle='#7bb1c4';ctx.lineWidth=1;ctx.strokeRect(fit.x,fit.y,fit.w,fit.h);
  if(selectedBin!==null){
    const t=cube.channels>1?selectedBin/(cube.channels-1):0;
    const y=fit.y+(1-t)*fit.h;
    ctx.strokeStyle='#e4aa76a0';ctx.setLineDash([5,7]);ctx.beginPath();ctx.moveTo(fit.x,y);ctx.lineTo(fit.x+fit.w,y);ctx.stroke();ctx.setLineDash([]);
  }
  if(hands.skeleton){
    drawHandSkeleton(ctx,hands.skeleton.right,{width:map.width,height:map.height},'#71d7ed');
    drawHandSkeleton(ctx,hands.skeleton.left,{width:map.width,height:map.height},'#e4aa76');
  }
  drawMarker(hands.right,'#71d7ed','R');drawMarker(hands.left,'#e4aa76','L');
}
function renderSpectrum(counts,selectedBin) {
  const w=spectrum.width,h=spectrum.height;
  specCtx.fillStyle='#1d2731';specCtx.fillRect(0,0,w,h);
  const left=36,top=12,plotW=w-58,plotH=h-43;
  specCtx.strokeStyle='#354958';specCtx.lineWidth=1;
  for(let i=0;i<5;i++) {let y=top+plotH*i/4;specCtx.beginPath();specCtx.moveTo(left,y);specCtx.lineTo(left+plotW,y);specCtx.stroke();}
  if(!counts)return;
  let max=1;for(const c of counts)max=Math.max(max,c);
  const bw=plotW/counts.length;
  const threshold=+el('threshold').value;
  for(let i=0;i<counts.length;i++){
    const intensity=Math.log1p(counts[i])/Math.log1p(max);
    const height=plotH*intensity;
    specCtx.fillStyle=i===selectedBin?'#edb883':counts[i]>threshold?'#4196b4':'#395463';
    specCtx.fillRect(left+i*bw,top+plotH-height,Math.max(.65,bw-.45),height);
  }
  if(selectedBin!==null){
    const x=left+(selectedBin+.5)*bw;
    specCtx.strokeStyle='#f5ba8d';specCtx.lineWidth=2;specCtx.beginPath();specCtx.moveTo(x,top);specCtx.lineTo(x,top+plotH);specCtx.stroke();
  }
  specCtx.fillStyle='#8faab8';specCtx.font='12px sans-serif';
  specCtx.fillText(cube.energy?`${cube.energy[0].toFixed(2)} keV`:'ADC 0',left,h-10);
  const last=cube.energy?`${cube.energy.at(-1).toFixed(2)} keV`:`ADC ${cube.channels-1}`;
  specCtx.textAlign='right';specCtx.fillText(last,w-18,h-10);specCtx.textAlign='left';
}
function clampBin() {
  const v=+el('fixed-bin-value').value;
  return Number.isFinite(v)?Math.max(0,Math.min(cube.channels-1,Math.floor(v))):0;
}
let lastWindowKey='';
function updateMapSums() {
  // Grayscale-on-bin: with Mappa di grigi or Bin fisso on and a bin selected,
  // the map shows the per-pixel integral over +/-N channels of the bin.
  const on=(el('map-window').checked||el('fixed-bin').checked)&&selectedBin!==null;
  const key=on?`w${selectedBin}`:'off';
  if(key===lastWindowKey)return;
  lastWindowKey=key;
  setMapSums(on?windowMap(cube,selectedBin,Math.max(0,Math.floor(+el('map-window-n').value||0))):mapSumsTotal);
}
function render() {
  if(!cube){renderMap();renderSpectrum(null,null);return;}
  currentPixel=pixelAt(hands.right);
  const counts=currentPixel?getSpectrum(cube,currentPixel.x,currentPixel.y):null;
  const raw=counts?leftBin(hands.left):null;
  selectedBin=counts?(el('fixed-bin').checked?clampBin():raw):null;
  updateMapSums();
  renderMap();
  renderSpectrum(counts,selectedBin);
  const mode=!counts?t('audioModeSilence'):selectedBin===null?t('audioModePoly'):t('audioModeMono');
  if(audioReady)audio.play(counts?chooseAmplitudes(counts,{...options(),selectedBin}):new Float32Array(cube.channels));
  el('coord').textContent=currentPixel?t('coord',currentPixel.x,currentPixel.y):t('coordEmpty');
  el('hand-status').textContent=t('hands',!!hands.right,!!hands.left);
  el('sonification-status').textContent=t('audioStatus',audioReady?mode:t('audioOff'));
  el('spectrum-meta').textContent=selectedBin===null?t('spectrumBins',cube.channels):t('spectrumBin',selectedBin,counts[selectedBin].toFixed(1));
}
function updateHands(next){hands=next;render();}
const overlay=el('hands-overlay');
function drawOverlaySkeleton(){
  if(!overlay.clientWidth||!overlay.clientHeight)return;
  overlay.width=overlay.clientWidth;overlay.height=overlay.clientHeight;
  const video=el('webcam');
  const vw=video.videoWidth||640,vh=video.videoHeight||480;
  const s=Math.min(overlay.width/vw,overlay.height/vh);
  const w=vw*s,h=vh*s,ox=(overlay.width-w)/2,oy=(overlay.height-h)/2;
  const octx=overlay.getContext('2d');
  octx.save();octx.translate(ox,oy);
  if(hands.skeleton){
    drawHandSkeleton(octx,hands.skeleton.right,{width:w,height:h},'#71d7ed');
    drawHandSkeleton(octx,hands.skeleton.left,{width:w,height:h},'#e4aa76');
  }
  octx.restore();
}

el('demo').addEventListener('click',()=>loadCube(createDemoCube(),t('demoName')));
el('demo-file').addEventListener('click', async () => {
  // Random example file from usable_data/ (manifest.json, regenerated by npm run demo-manifest)
  try{
    const manifest = await (await fetch('/usable_data/manifest.json')).json();
    const name = manifest.files[Math.floor(Math.random()*manifest.files.length)];
    const buf = await (await fetch('/usable_data/' + encodeURIComponent(name))).arrayBuffer();
    const next = await readXrfFile(new File([buf], name, {type: 'application/octet-stream'}));
    loadCube(next, name);
  }catch(error){message(t('errDemoFile',error.message),true);}
});
el('file').addEventListener('change',async event=>{
  const file=event.target.files?.[0];if(!file)return;
  message(t('reading',file.name));
  try{const next=await readXrfFile(file);loadCube(next,file.name);}catch(error){message(error.code==='MEMORY_LIMIT'?t('errMemoryLimit'):t('errLoad',error.message),true);}
  event.target.value='';
});
el('camera-start').addEventListener('click',async()=>{
  if(!cube)return;
  el('camera-start').disabled=true;
  message(t('camInit'));
  try {
    if(el('mouse-mode').checked){el('mouse-mode').checked=false;updateHands({left:null,right:null});}
    tracker=new HandTracker(el('webcam'),next=>{updateHands(next);drawOverlaySkeleton();});
    await tracker.start();
    el('camera-stop').disabled=false;
    message(t('camActive'));
  }catch(error){tracker?.stop();tracker=null;el('camera-start').disabled=false;message(t('camErr',error.message),true);}
});
el('camera-stop').addEventListener('click',()=>{
  tracker?.stop();tracker=null;
  el('camera-start').disabled=!cube;el('camera-stop').disabled=true;message(t('camStopped'));
});
el('audio-start').addEventListener('click',async()=>{
  try {await audio.start();audio.configure(cube,...frequencyRange());audioReady=true;el('audio-start').disabled=true;el('audio-stop').disabled=false;render();message(t('audioOn'));}
  catch(error){message(t('webAudioErr',error.message),true);}
});
el('audio-stop').addEventListener('click',async()=>{
  await audio.stop();audioReady=false;el('audio-start').disabled=!cube;el('audio-stop').disabled=true;render();message(t('audioMuted'));
});
for(const id of ['threshold','voices','volume'])el(id).addEventListener('input',()=>{
  el(id+'-value').textContent=id==='volume'?el(id).value+'%':el(id).value;render();
});
for(const id of ['freq-min','freq-max'])el(id).addEventListener('change',()=>{
  if(!audioReady||!cube)return;
  try{audio.configure(cube,...frequencyRange());render();}catch(error){message(error.message,true);}
});
el('colormap').addEventListener('change',()=>{buildHeatmap(el('colormap').value);render();});
// Mouse test: cursor = right index; Shift = left hand at cursor; Shift+wheel
// moves the virtual left hand vertically (mono); releasing Shift returns to polyphony.
let mouseRight=null,shiftDown=false,wheelLeftY=null,wheelRem=0;
function applyMouseHands(){
  const left=(shiftDown&&mouseRight)?{x:mouseRight.x,y:wheelLeftY===null?mouseRight.y:wheelLeftY}:null;
  updateHands({right:mouseRight,left});
}
el('mouse-mode').addEventListener('change',()=>{
  if(el('mouse-mode').checked&&tracker){tracker.stop();tracker=null;el('camera-stop').disabled=true;el('camera-start').disabled=false;}
  mouseRight=null;shiftDown=false;wheelLeftY=null;wheelRem=0;
  updateHands({right:null,left:null});
  if(el('mouse-mode').checked)message(t('mouseHint'));
});
map.addEventListener('pointermove',event=>{
  if(!el('mouse-mode').checked||!cube)return;
  const rect=map.getBoundingClientRect();
  mouseRight={x:(event.clientX-rect.left)/rect.width,y:(event.clientY-rect.top)/rect.height};
  if(event.shiftKey!==shiftDown)shiftDown=event.shiftKey;
  applyMouseHands();
});
map.addEventListener('pointerleave',()=>{if(el('mouse-mode').checked){mouseRight=null;wheelRem=0;applyMouseHands();}});
map.addEventListener('wheel',event=>{
  if(!el('mouse-mode').checked||!shiftDown||!mouseRight)return;
  event.preventDefault();
  const dy=event.deltaY*(event.deltaMode===1?33:event.deltaMode===2?map.height:1);
  // Wheel steps are quantized in ~100px notches (1 notch = 2 bins). Trackpad
  // momentum bursts (thousands of px at once) and deltaMode quirks stay
  // proportional instead of making the hand jump; arrows give 1-bin steps.
  wheelRem+=dy;
  const notches=Math.trunc(wheelRem/100);
  if(!notches)return;
  wheelRem-=notches*100;
  const per=fit?fit.h/(cube.channels*map.height):1/(cube.channels*map.height);
  wheelLeftY=Math.max(0,Math.min(1,(wheelLeftY===null?mouseRight.y:wheelLeftY)-notches*2*per));
  applyMouseHands();
},{passive:false});
window.addEventListener('keydown',event=>{
  if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return;
  if(!el('mouse-mode').checked||!cube||!mouseRight)return;
  event.preventDefault();
  shiftDown=true; // arrows engage the virtual left hand like Shift does
  const per=fit?fit.h/(cube.channels*map.height):1/(cube.channels*map.height);
  wheelLeftY=Math.max(0,Math.min(1,(wheelLeftY===null?mouseRight.y:wheelLeftY)+(event.key==='ArrowUp'?-per:per)));
  applyMouseHands();
});
window.addEventListener('keydown',event=>{if(event.key==='Shift'&&!shiftDown){shiftDown=true;if(el('mouse-mode').checked)applyMouseHands();}});
window.addEventListener('keyup',event=>{if(event.key==='Shift'){shiftDown=false;wheelLeftY=null;wheelRem=0;if(el('mouse-mode').checked)applyMouseHands();}});
window.addEventListener('blur',()=>{if(el('mouse-mode').checked){shiftDown=false;mouseRight=null;wheelRem=0;applyMouseHands();}});
// Touch: finger on map = pixel (right-hand role); finger on spectrum = bin
// (left-hand role). Lifting the finger removes that hand, like mouse mode;
// "Bin fisso" still pins a bin without a finger. While the camera runs, its
// per-frame updates take precedence over touch.
let touchRight=null,touchLeft=null;
function touchPoint(event,canvas){
  const t=event.changedTouches[0];if(!t)return null;
  const rect=canvas.getBoundingClientRect();
  return {x:Math.max(0,Math.min(1,(t.clientX-rect.left)/rect.width)),y:Math.max(0,Math.min(1,(t.clientY-rect.top)/rect.height))};
}
function applyTouch(){updateHands({right:touchRight,left:touchLeft});}
function mapTouch(event){if(!cube)return;touchRight=touchPoint(event,map);applyTouch();}
function specTouch(event){
  if(!cube)return;
  const p=touchPoint(event,spectrum);if(!p)return;
  const C=cube.channels,f=fit||{x:0,y:0,w:map.width,h:map.height};
  const bin=Math.max(0,Math.min(C-1,Math.floor((p.x*spectrum.width-36)/((spectrum.width-58)/C))));
  const t=C>1?1-bin/(C-1):1;
  touchLeft={x:.5,y:(f.y+t*f.h)/map.height};
  applyTouch();
}
for(const type of ['touchstart','touchmove']){map.addEventListener(type,mapTouch,{passive:true});spectrum.addEventListener(type,specTouch,{passive:true});}
for(const type of ['touchend','touchcancel']){
  map.addEventListener(type,()=>{touchRight=null;applyTouch();});
  spectrum.addEventListener(type,()=>{touchLeft=null;applyTouch();});
}
window.addEventListener('pagehide',()=>{audio.silence();tracker?.stop();});
// View transforms (rotate/flip the picture; data coordinates stay untouched).
function applyXform(){
  if(!cube)return;
  const {w,h}=displaySize();
  heatmap.width=w;heatmap.height=h;
  buildHeatmap(el('colormap').value);
  render();
}
el('xform-ccw').addEventListener('click',()=>{xform.rot=(xform.rot+3)%4;applyXform();});
el('xform-cw').addEventListener('click',()=>{xform.rot=(xform.rot+1)%4;applyXform();});
el('xform-fh').addEventListener('click',()=>{xform.fh=!xform.fh;applyXform();});
el('xform-fv').addEventListener('click',()=>{xform.fv=!xform.fv;applyXform();});
// m/q energy calibration for the displayed bins: E[bin] = q + m·bin (keV).
function applyCalibration(){
  if(!cube)return;
  const m=+el('cal-m').value,q=+el('cal-q').value;
  if(Number.isFinite(m)&&Number.isFinite(q)&&m>0){
    const e=new Float64Array(cube.channels);
    for(let k=0;k<cube.channels;k++)e[k]=q+m*k;
    cube.energy=e;
  }else cube.energy=baseEnergy;
  showMetadata(el('file-name').textContent);
  if(audioReady)audio.configure(cube,...frequencyRange());
  render();
}
for(const id of ['cal-m','cal-q'])el(id).addEventListener('change',applyCalibration);
const exclusiveToggles=['peak-mode','map-window','fixed-bin'];
for(const id of ['peak-mode','peak-window','map-window','map-window-n','fixed-bin','fixed-bin-value'])el(id).addEventListener('input',()=>{if(exclusiveToggles.includes(id)&&el(id).checked)for(const other of exclusiveToggles)if(other!==id)el(other).checked=false;render();});
// Language switch (IT/EN): persist the choice, re-translate the static DOM,
// refresh the dynamic readouts (data summary, status chips, canvases).
for(const b of document.querySelectorAll('.lang-btn'))b.addEventListener('click',()=>{setLang(b.dataset.lang);applyI18n();if(cube){showMetadata(el('file-name').textContent);render();}});
applyI18n();
render();
