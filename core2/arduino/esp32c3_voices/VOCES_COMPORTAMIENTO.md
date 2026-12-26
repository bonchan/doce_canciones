# Voces: qué hace cada tipo y qué params usa

El tipo de voz es el campo `name` (SET `{"name": "LLAMA"}`). Cada tipo corre un
algoritmo distinto en `organismo_comportamiento.h`, y **el mismo param puede
significar cosas distintas según la voz**. Un param que una voz no lee no hace
nada en esa voz.

Un nodo sin tipo guardado arranca como `NONE` (en silencio).

## Dos familias

- **Loop continuo, se modula el volumen:** INTENTA, CRUJE, SALPICA, ACARICIA,
  VOZSEMILLA. El WAV se repite sin parar y solo se mueve el volumen.
- **WAV completo y después silencio:** LLAMA, RESOPLA, CANTA. Cada aparición es
  el archivo entero, después una pausa.

## Por voz

| Voz | Params que lee |
|---|---|
| LLAMA | volume, restMovement |
| INTENTA | volume, restMovement, initialPresence, latentVolume, entrance, duration |
| RESOPLA | igual que INTENTA + irregularity |
| CRUJE | igual que INTENTA + irregularity |
| VOZSEMILLA | contact (solo) |
| SALPICA | volume, presence |
| ACARICIA | volume, meeting |
| CANTA | volume, appearance, doubt |

Ninguna voz lee **airMovement, aperture, answer ni expansion**.

### LLAMA
Reproduce el WAV completo con un fade-in corto (0.35 s) y espera.
- `restMovement`: **cada cuánto vuelve**. 0 = cada 60–120 s, 1 = cada 7–18 s.

### INTENTA
Loop continuo con "espasmos" de volumen (seno elevado a la 12: casi plano con
picos bruscos).
- `restMovement`: **velocidad y fuerza de los espasmos**. 0 = sin espasmos.

### RESOPLA
Reproduce el WAV una vez por respiración y hace pausa.
- `restMovement`: **velocidad de reproducción, que también cambia la altura**
  (0.62× a 2.4×), y **la pausa entre respiraciones** (2.8 s a 15 ms).
- `irregularity`: un poco de variación aleatoria en ambas cosas (±5–8 %).

### CRUJE
Loop cortado por tres senos mezclados: cuando bajan de un umbral el sonido casi
se corta.
- `restMovement`: **velocidad y cantidad de cortes**.
- `irregularity`: sube el umbral, así hay más huecos.

### VOZSEMILLA
La única que usa el sensor de cobre. Al tocar, la voz crece con el tiempo y salta
de altura ("rezo → chisme"). Al soltar vuelve en unos 3 s.
- `contact`: solo escala la sensibilidad del sensor.
- El volumen está fijo en el código: **`volume` no hace nada acá**.

### SALPICA
Respiración lenta (dos senos muy lentos, ciclos de ~60–100 s).
- `presence`: profundidad de la respiración. 1 = plano.

### ACARICIA
Oleaje muy suave (dos senos lentos).
- `meeting`: sube el piso, así el oleaje es todavía más chico.

### CANTA
Motor V4 (`canta_motor.h` + `canta_pcm.h`). Reproduce el WAV cada tanto, cada vez
distinto.
- `appearance`: cada cuánto. 0 = 6–10 min, 0.25 = 3–5 min, 0.5 = 1–2 min,
  0.75 = 20–45 s, 1 = 5–15 s. También espera eso al arrancar.
- `doubt`: cuánto cambia cada vez (tempo, registro, un tramo en vez del archivo
  entero, una pausa en el medio). 0 = el WAV tal cual.
- `doubt` necesita un WAV PCM mono de 16 bits a 44.1 kHz **sin metadatos**. Con
  otro formato suena el original y lo avisa por Serial.
- `AUDIO_PLAY` en CANTA hace una aparición con `doubt`, y no suena con MUTE.

## La sala: silencio y confianza (PIR)

Cada voz lee la telemetría de los PIR de su zona y decide sola qué hacer. El PIR
no manda nada especial. Ver `entorno_rx.h`.

1. Alguien se mueve: la voz se calla.
2. Vuelve si hay calma por un rato, **o** si la persona sigue moviéndose y la voz
   empieza a confiar.
3. Si pasa mucho tiempo sin movimiento, olvida esa confianza.

Se configura por nodo en la web:

| Param | Qué es |
|---|---|
| `pirSilence` | cuánto se calla: 0 = ignora el PIR, 1 = silencio total |
| `calmTime` | segundos sin movimiento hasta volver |
| `trustTime` | segundos de movimiento hasta confiar. 0 = nunca |
| `trustMemory` | segundos sin movimiento hasta olvidar |

Lo que no se setea usa el valor propio de la voz (`confianza.h`):

| Voz | pirSilence | calmTime | trustTime | trustMemory |
|---|---|---|---|---|
| CRUJE | 1 | 6 | 36 | 180 |
| RESOPLA | 1 | 10 | 40 | 180 |
| ACARICIA | 1 | 15 | 45 | 180 |
| INTENTA | 1 | 20 | 50 | 180 |
| SALPICA | 1 | 26 | 56 | 180 |
| LLAMA | 1 | 37 | 67 | 180 |
| CANTA | 1 | 43 | 73 | 180 |
| VOZSEMILLA | 0 (suena al tocarla) | 31 | 61 | 180 |

La vuelta tarda unos 10 s más. Sin PIR todas suenan normal.

## Lo que sí es común

- INTENTA, RESOPLA y CRUJE comparten la misma entrada
  (`entrance` / `duration` / `initialPresence`) y el mismo piso `latentVolume`.
  En esas tres significan lo mismo.
- `volume` **no es comparable entre voces**. Cada voz lo multiplica por una
  ganancia propia (`gananciaCuerpo` en `defaultsVoz()`):

  | Voz | Multiplicador |
  |---|---|
  | CRUJE | ×3.5 |
  | VOZSEMILLA | ×3 (pero ignora `volume`) |
  | INTENTA | ×2 |
  | LLAMA, SALPICA | ×1 |
  | RESOPLA | ×0.5 |
  | ACARICIA, CANTA | no aplican el multiplicador |
