#pragma once
#include <stdint.h>

// Cómo reacciona cada voz al PIR si no se le configuró otra cosa. Los cuatro
// valores se cambian por nodo desde la web (SET); la lógica está en entorno_rx.h.
struct ReaccionPir{
  float silencio;   // pirSilence:  cuánto se calla con movimiento. 0 = nada, 1 = del todo
  float calma;      // calmTime:    segundos sin movimiento hasta volver a sonar
  float confianza;  // trustTime:   segundos de movimiento hasta confiar. 0 = nunca
  float memoria;    // trustMemory: segundos sin movimiento hasta olvidar esa confianza
};

inline ReaccionPir reaccionVoz(TipoVoz voz){
  switch(voz){
    case CRUJE:    return {1, 6,36,180};
    case RESOPLA:  return {1,10,40,180};
    case ACARICIA: return {1,15,45,180};
    case INTENTA:  return {1,20,50,180};
    case SALPICA:  return {1,26,56,180};
    case LLAMA:    return {1,37,67,180};
    case CANTA:    return {1,43,73,180};
    // Suena cuando la tocan, y quien la toca se mueve: por defecto no se calla.
    case VOZSEMILLA:return {0,31,61,180};
    default:       return {0, 0, 0,180};
  }
}

// 0 hasta `espera` segundos, después sube suave a 1 en VUELTA_S segundos.
#define VUELTA_S 10.0f
inline float apertura(uint32_t ms,float espera){
  float u=(ms/1000.f-espera)/VUELTA_S;
  return u<=0?0:u>=1?1:u*u*(3-2*u);
}
