#pragma once
#include <math.h>
#include <string.h>
struct CantaPlan {
 float pitch=1, tempo=1, curva=0, inicio=0, fin=1, pausa=0;
};
static float cantaEspera(float a,float u){
 const float lo[]={360,180,60,20,5},hi[]={600,300,120,45,15};
 float x=a*4; int i=x>=4?3:int(x);float f=x-i;
 return (1-f)*(lo[i]+u*(hi[i]-lo[i]))+f*(lo[i+1]+u*(hi[i+1]-lo[i+1]));
}
// WAV virtual. Dos ventanas de 46 ms solapadas al 50%.
// El reloj I2S controla el registro. El avance de las ventanas controla el tempo.
class CantaPCM : public AudioFileSource {
 AudioFileSourceLittleFS archivo;
 static constexpr int H=1024;
 uint8_t header[44]={};
 int16_t ventana[2*H], cola[H]={}, salida[H];
 uint32_t pos=0,total=0,cache=0xffffffffu,primero=0,largo=0,muestras=0,n=0;
 CantaPlan plan;
 uint32_t basePCM=0,validas=0;
 void leerVentana(uint32_t j){
   uint32_t keep=0;
   if(j>=basePCM && j<basePCM+validas){
     keep=basePCM+validas-j;
     memmove(ventana,ventana+(j-basePCM),keep*2);
   }
   basePCM=j;validas=keep;
   if(j<muestras){
     uint32_t len=muestras-j;
     if(len>2*H)len=2*H;
     uint32_t dest=44+2*(j+keep);
     if(len>keep && (archivo.getPos()==dest || archivo.seek(dest,SEEK_SET)))
       validas+=archivo.read(ventana+keep,2*(len-keep))/2;
   }
   if(validas<2*H)memset(ventana+validas,0,2*(2*H-validas));
 }
 void bloque(uint32_t k){
   if(k==cache)return;
   if(!k || k!=cache+1)memset(cola,0,sizeof cola);
   cache=k;
   float t=float(k*H)/n;
   float lugar=t+plan.curva*t*(1-t);
   uint32_t j=primero+uint32_t(lugar*largo);
   leerVentana(j);
   const float centro=.42f*n, radio=plan.pausa*22050;
   const bool cerca=plan.pausa>0 && float(k*H+H)>=centro-radio-2601 && float(k*H)<=centro+radio+2601;
   for(int i=0;i<H;i++){
     float w=float(i)/H; w=w*w*(3-2*w);
     float y=cola[i]+w*(ventana[i]-float(cola[i]));
     cola[i]=ventana[i+H];
     uint32_t at=k*H+i;
     if(at>=n){salida[i]=0;continue;}
     float env=1.f;
     if(at<3500)env=at/3500.f;
     if(n-at<6500)env=fminf(env,(n-at)/6500.f);
     if(cerca){
       float dist=fabsf(float(at)-centro);
       env*=fminf(1.f,fmaxf(0.f,(dist-radio)/2600));
     }
     salida[i]=int16_t(y*env);
   }
 }
public:
 CantaPCM(const char* path,CantaPlan p):archivo(path),plan(p){
   uint32_t size=archivo.getSize();
   if(size<48 || archivo.read(header,44)!=44 ||
      memcmp(header,"RIFF",4)||memcmp(header+8,"WAVEfmt ",8)||
      memcmp(header+20,"\1\0\1\0\104\254\0\0",8)||
      memcmp(header+32,"\2\0\20\0data",8))return;
   uint32_t bytes;memcpy(&bytes,header+40,4);
   if(bytes>size-44||bytes<44100||bytes>16000000)return;
   muestras=bytes/2;primero=uint32_t(muestras*p.inicio);
   largo=uint32_t(muestras*p.fin)-primero;
   n=uint32_t(largo*p.pitch/p.tempo);
   total=44+2*n;bytes=total-8;memcpy(header+4,&bytes,4);
   bytes=total-44;memcpy(header+40,&bytes,4);
 }
 bool isOpen() override{return archivo.isOpen();}
 bool close() override{return archivo.close();}
 uint32_t getSize() override{return total;}
 uint32_t getPos() override{return pos;}
 bool seek(int32_t off,int origin) override{
   int64_t dest=int64_t(off)+(origin==SEEK_SET?0:origin==SEEK_CUR?pos:total);
   if(dest<0||dest>total)return false;
   pos=dest;return true;
 }
 uint32_t read(void *dst,uint32_t len) override{
   uint32_t done=0;
   while(done<len && pos<total){
     uint32_t avail;uint8_t* src;
     if(pos<44){src=header+pos;avail=44-pos;}
     else{
       bloque((pos-44)/(2*H));uint32_t offset=(pos-44)%(2*H);
       src=(uint8_t*)salida+offset;avail=2*H-offset;
     }
     if(avail>len-done)avail=len-done;
     if(avail>total-pos)avail=total-pos;
     memcpy((uint8_t*)dst+done,src,avail);pos+=avail;done+=avail;
   }
   return done;
 }
};
