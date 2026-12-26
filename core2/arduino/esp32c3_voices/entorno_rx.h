#pragma once
#include "confianza.h"

// ============================================================
// SALA: cada voz lee el PIR y decide qué hacer
//
// esp32C3_pir no manda nada especial: publica su telemetría de siempre. Cada
// voz busca los PIR de su zona, la lee y reacciona según su propia config:
//
//   1. Alguien se mueve: se calla (pirSilence dice cuánto).
//   2. Vuelve a sonar por cualquiera de estos dos caminos:
//        calma      calmTime segundos sin movimiento
//        confianza  la persona sigue ahí y la voz se acostumbra: trustTime
//                   segundos de movimiento
//   3. Después de trustMemory segundos sin movimiento olvida la confianza:
//      quien llega más tarde la vuelve a asustar.
//
// Sin PIR (apagado, sin red, calentando, desconectado) suena normal. Con más
// de un PIR en la zona cuenta el movimiento de cualquiera. No afecta a
// AUDIO_PLAY. El comportamiento sigue corriendo por debajo, como con MUTE.
// ============================================================

static const uint32_t PIR_PERDIDO_MS = 5000;     // el PIR publica cada segundo
static const uint32_t MOVIMIENTO_MS  = 2500;     // más que el segundo entre mensajes
static const uint32_t CALMA_MAX_MS   = 3600000;

static uint32_t recibidoEn=0, ultimoMovimiento=0, ultimoPaso=0;
static bool hayPir=false;
static float nivelSala=1;      // 0 = asustada, 1 = tranquila
static float confianzaMs=0;    // movimiento acumulado

// ---------- Config: lo seteado o, si no, lo propio de la voz ------------------
static ReaccionPir reaccionActual(){
  ReaccionPir r=reaccionVoz(vozActual);
  r.silencio =vozClamp(valorO(pirSilence,r.silencio),0,1);
  r.calma    =fmaxf(0.f,valorO(calmTime,r.calma));
  r.confianza=fmaxf(0.f,valorO(trustTime,r.confianza));
  r.memoria  =fmaxf(0.f,valorO(trustMemory,r.memoria));
  return r;
}

// La llama publishConfig(). Publica siempre los cuatro, también los que no se
// setearon: así la web muestra los valores que la voz está usando.
static void agregarConfigPir(JsonDocument &doc){
  identificarVoz();
  ReaccionPir r=reaccionActual();
  doc["pirSilence"]=r.silencio;
  doc["calmTime"]=r.calma;
  doc["trustTime"]=r.confianza;
  doc["trustMemory"]=r.memoria;
}

// ---------- Escuchar los PIR de la zona ---------------------------------------
// El announce es retained: al conectarse llegan los de toda la zona. Solo se
// suscribe a la telemetría de los que son PIR, no a la de las otras voces.
static void leerAnnounce(const char* id,int idLen,const byte* payload,unsigned int length){
  JsonDocument filtro,doc;
  filtro["type"]=true;
  if(deserializeJson(doc,payload,length,DeserializationOption::Filter(filtro)))return;
  if(strcmp(doc["type"]|"","sensor.pir")!=0)return;
  char topic[96];
  snprintf(topic,sizeof(topic),"installation/%s/%.*s/telemetry",ZONE,idLen,id);
  mqttClient.subscribe(topic);
  Serial.print("PIR: escuchando ");Serial.println(topic);
}

static void leerPir(const byte* payload,unsigned int length){
  JsonDocument doc;
  if(deserializeJson(doc,payload,length))return;
  const char* st=doc["state"]|"";
  // warmup, lost y stuck no dicen nada de la sala.
  bool calmo=strcmp(st,"clear")==0;
  if(!calmo && strcmp(st,"movement")!=0 && strcmp(st,"constant")!=0)return;

  uint32_t ahora=millis(),quieto=0;
  if(calmo){
    // ago_ms -1: el PIR recién arranca y todavía no vio a nadie.
    quieto=(doc["ago_ms"]|-1L)<0 ? CALMA_MAX_MS : (doc["for_ms"]|0UL);
    if(quieto>CALMA_MAX_MS)quieto=CALMA_MAX_MS;
  }
  uint32_t visto=ahora-quieto;
  if(!hayPir || int32_t(visto-ultimoMovimiento)>0)ultimoMovimiento=visto;
  recibidoEn=ahora;hayPir=true;
}

// Los mensajes de la zona se atienden acá; los comandos siguen a device_base.h.
static void recibirMqtt(char* topic,byte* payload,unsigned int length){
  char prefijo[48];
  int n=snprintf(prefijo,sizeof(prefijo),"installation/%s/",ZONE);
  if(strncmp(topic,prefijo,n)==0){
    const char* id=topic+n;
    const char* barra=strchr(id,'/');
    if(barra && strcmp(barra,"/announce")==0){leerAnnounce(id,barra-id,payload,length);return;}
    if(barra && strcmp(barra,"/telemetry")==0){leerPir(payload,length);return;}
  }
  mqttCallback(topic,payload,length);
}

// En cada (re)conexión, desde onConnected().
static void escucharZona(){
  char topic[96];
  snprintf(topic,sizeof(topic),"installation/%s/+/announce",ZONE);
  mqttClient.setCallback(recibirMqtt);
  mqttClient.subscribe(topic);
}

// ---------- Reacción (en cada vuelta de loop, antes de tickAudio) -------------
static bool hayMovimiento(){
  return hayPir && millis()-ultimoMovimiento<MOVIMIENTO_MS;
}

static void aplicarSala(){
  uint32_t ahora=millis(),dt=ahora-ultimoPaso;
  if(!dt || !i2sOut)return;
  ultimoPaso=ahora;
  if(dt>1000)dt=1000;
  if(hayPir && ahora-recibidoEn>PIR_PERDIDO_MS)hayPir=false;

  ReaccionPir r=reaccionActual();
  uint32_t quietud=ahora-ultimoMovimiento;

  // Tope = confianza completa. No se olvida antes de que la voz ya esté
  // abierta por calma, para que no se corte justo cuando la persona se va.
  float tope=1000*(r.confianza+VUELTA_S);
  if(hayMovimiento())confianzaMs=fminf(tope,confianzaMs+dt);
  else if(quietud>1000*fmaxf(r.memoria,r.calma+VUELTA_S))confianzaMs=0;

  float meta=1.f;
  if(hayPir){
    meta=apertura(quietud,r.calma);
    if(r.confianza>0)meta=fmaxf(meta,apertura(uint32_t(confianzaMs),r.confianza));
  }

  // Se calla en 0.18 s, vuelve en 6 s o más.
  float paso=(dt>40?40:dt)/(meta<nivelSala?180.f:6000.f);
  if(meta>nivelSala)nivelSala=fminf(meta,nivelSala+paso);
  else nivelSala=fmaxf(meta,nivelSala-paso);

  bool prueba=audioDirectPlaying || (vozActual==CANTA && cantaPrueba && estado.vozActiva);
  i2sOut->SetGain(prueba ? 1.f : 1.f-r.silencio*(1.f-nivelSala));
}
