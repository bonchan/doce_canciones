#pragma once
static float cantaAnterior=-1, cantaMemoria=0;
static uint32_t cantaDesde=0,cantaDemora=0;
static float cantaAzar=0;
static void cantaProgramar(float a,bool nueva){
 if(nueva){cantaDesde=millis();cantaAzar=vozRandom(0,1);}
 cantaAnterior=a;
 cantaDemora=uint32_t(1000*cantaEspera(a,cantaAzar));
 Serial.printf("CANTA espera %.1f s | aparicion=%.3f\n",cantaDemora*.001f,a);
}
static bool cantaPrueba=false;
static void comportamientoCanta(float,const ParametrosPagina &d,bool manual=false){
 float a=vozClamp(valorO(appearance,d.aparicion),0,1);
 float v=vozClamp(valorO(doubt,d.duda),0,1);
 if(manual){
   cantaPrueba=false;
   audioBehaviorStop();
   estado.vozActiva=false;
 }else if(estado.vozActiva){
   if(!audioBehaviorIsPlaying()){
     Serial.printf("CANTA V4 duracion real %.2f s\n",(millis()-estado.inicioAparicionMs)*.001f);
     cantaPrueba=false;estado.vozActiva=false;aplicarVolumen(0);cantaProgramar(a,true);
   }
   return;
 }
 if(cantaAnterior<0)cantaProgramar(a,true);
 else if(a!=cantaAnterior)cantaProgramar(a,false);
 if(!manual && uint32_t(millis()-cantaDesde)<cantaDemora)return;
 CantaPlan p;
 if(v>0){
   cantaMemoria=.22f*cantaMemoria+.78f*vozRandom(-1,1);
   p.pitch=powf(2.f,3.5f*v*cantaMemoria/12.f);
   p.tempo=1+v*vozRandom(-.30f,.46f);
   p.curva=v*vozRandom(-.34f,.34f);
   if(vozRandom(0,1)<.85f*v){
     p.inicio=v*vozRandom(.05f,.32f);
     p.fin=1-v*vozRandom(.12f,.38f);
   }
   if(vozRandom(0,1)<.35f*v)p.pausa=v*vozRandom(.16f,.44f);
 }
 audioBehaviorSetRateMultiplier(p.pitch);
 aplicarVolumen(valorO(volume,d.volumen)*(1-v*vozRandom(0,.16f)));
 Serial.printf("CANTA duda=%.2f registro=%.3f tempo=%.3f curva=%.2f tramo=%.2f..%.2f pausa=%.2f\n",v,p.pitch,p.tempo,p.curva,p.inicio,p.fin,p.pausa);
 estado.vozActiva=audioBehaviorStartFromBeginning(v>0?&p:nullptr);
 if(!estado.vozActiva){aplicarVolumen(0);cantaProgramar(a,true);return;}
 cantaPrueba=manual;
 estado.inicioAparicionMs=millis();estado.apariciones++;
}
