// What the model learns about pictures. Five colors: top of the sky, bottom of the sky, far things, near things, light.
export const PALETTES = `
dawn calm: 2b3a67 f2b7a0 7d7ca3 2a2f4f ffe0b8 | 3e5c76 f7c9b6 8fa3b8 283845 fff1d6 | 51557e f6c6c7 9a8fb5 2e2c50 ffe9d2
dawn dreamy: 6d5bba f8b7d0 a78bd0 3b2f63 fff0f5 | 5b7db1 fbc4d8 b39bc8 39416e fff3e2 | 7a6fb0 ffd3c0 c49ac0 40366b fff6df
dawn romantic: 8a4f7d ffb199 c97b8e 4a2545 ffe6d0 | 74466b ff9e9e b86b85 3a1f3d ffdcc4
dawn happy: 4a90c2 ffd08a 86b6c9 2f5d73 fff6c9 | 5aa7d6 ffbe98 9cc5cf 355c7d fff4d1
dawn epic: 1f2a52 ff9a5a 6b5a86 1a1b38 ffe1a8 | 24305e f7a072 7a6088 1b1d3d ffd9a0
day calm: 6fa8dc dcecf5 9bbfb5 3f6b5e ffffff | 7fb2c9 eef3ea a6bfa3 48665a fffdf2 | 88a9c3 f3ead9 b9b59b 57614c fffaf0
day happy: 2e9bea bfe9ff 6cc39a 1f7a5a fff27a | 27a4c9 ffe9a8 f29f58 b5433a ffffff | 35a7ff c9f2ff ffb84d e4572e fffbe0
day energetic: ff5a36 ffd23f f08a24 8c1c13 ffffff | 0077ff 7ff0ff ff3d7f 1b1464 fff200 | f72585 ffb703 fb5607 3a0ca3 ffffff
day epic: 2f5d8a d9cdb8 7b8792 2a3440 fff3d1 | 3c6e8f e8dcc0 8a8f8a 30383a fff7dc
day dreamy: 9ad1e3 fbe4ee c3c7e8 7d84b2 ffffff | a8d8c9 fdf0d5 d3c6e0 7a7fa8 ffffff
day sad: 7b8a97 c4ccd1 8f9ba3 3f4a52 e8edef | 6c7a89 b9bfc4 85898f 383f47 dfe5e8
dusk calm: 34406b f0a986 7a6f95 26264a ffd9a6 | 3d4a78 eab08f 86799a 282a4d ffe3b9
dusk romantic: 4b1d52 ff7a6b a8477a 2b1036 ffd0a1 | 5c2751 ff8c69 b5506f 2d1330 ffd6ae | 6a2c70 f08a5d b83b5e 2f1238 ffe3a9
dusk energetic: 2d0f5e ff5e5b d1367f 1a0836 ffd23f | 3a0ca3 ff6d3a f72585 170345 ffe066
dusk dreamy: 463a8c f6a5c0 9d72b8 251f52 ffe4c9 | 3f4d9a ffb3a7 a881bd 262a5c ffedd1
dusk epic: 1b1f4a ff7b3a 6d3b63 120f2b ffcf70 | 251a45 f2643d 7a3558 150c28 ffc46b
dusk dark: 1c1530 b5454a 4a2743 0f0a1c ff9d6e | 201a33 a23e48 47293f 100b1d f4a26b
dusk happy: 2f6fb3 ffb35c e2725b 553c6b fff0b5 | 3f88c5 ff9f6b d9668a 4b3b73 fff2c0
night calm: 0c1a3a 2f4a73 1e335a 08101f dfe9ff | 10203f 3d5a80 24406a 0a1424 e6f0ff | 0b2230 2c5d68 1b4250 071620 e3fbf5
night dark: 07070f 1c1c2e 121220 030307 c9d1ff | 0a0a0a 2a1a1f 1a1014 040404 ff4d4d | 060b12 13303a 0d1f27 020609 8ff0e0
night energetic: 0b0033 7209b7 3a0ca3 05001a 4cc9f0 | 12002b f72585 560bad 08001a 72efdd | 001233 0466c8 023e7d 000814 ff5400
night dreamy: 15123f 6a4c93 3b2f6b 0b0922 ffd6ff | 1a1446 8265a7 4b3a7e 0d0a28 fde2e4
night epic: 050a1f 27408b 14245a 02040d ffe8a3 | 0a0820 4b2a6b 221546 05030f ffd685
night romantic: 1f0a24 8e2f5c 4a1a3e 10041a ffb3ba | 240b2e 9b3d6b 541f4c 12051a ffc4c0
night sad: 0f1626 34435c 212d42 090e18 b9c7dc | 121a22 3a4a57 24313c 0a1016 c1d0da
night happy: 10205a 5b4fc0 2f3a94 0a1236 ffe45e | 0d2b52 1f8a9c 155872 071a30 ffd166`.trim();
export const MOODS = ['calm', 'dark', 'happy', 'energetic', 'dreamy', 'romantic', 'epic', 'sad'], TIMES = ['dawn', 'day', 'dusk', 'night'];
// scene: where the horizon may be (0 top, 9 bottom), whether there is a sun or moon, and what may be added.
export const SCENES = {
  city: { hz: [6, 7], sun: 0.7, add: ['birds', 'fog', 'stars', 'rain', 'windows'] }, mountains: { hz: [5, 7], sun: 0.85, add: ['birds', 'fog', 'stars', 'snow', 'trees'] }, ocean: { hz: [4, 6], sun: 1, add: ['birds', 'stars', 'boat', 'fog'] }, desert: { hz: [5, 7], sun: 1, add: ['stars', 'birds', 'cactus'] },
  forest: { hz: [5, 7], sun: 0.8, add: ['fog', 'birds', 'fireflies', 'rain', 'snow'] }, space: { hz: [7, 9], sun: 0.3, add: ['stars', 'planet', 'ring', 'nebula'] }, road: { hz: [4, 6], sun: 1, add: ['stars', 'grid', 'palms', 'fog'] }, clouds: { hz: [6, 8], sun: 0.8, add: ['birds', 'stars', 'balloon'] },
  field: { hz: [5, 7], sun: 0.9, add: ['birds', 'flowers', 'tree', 'fireflies'] }, street: { hz: [5, 6], sun: 0.1, add: ['rain', 'windows', 'fog', 'lamps'] }, waves: { hz: [3, 7], sun: 0, add: ['grain', 'glow'] }, shapes: { hz: [3, 7], sun: 0, add: ['grain', 'lines', 'dots'] },
  flow: { hz: [3, 7], sun: 0, add: ['grain', 'glow'] }, rays: { hz: [4, 6], sun: 1, add: ['grain', 'dots', 'stars'] }, portrait: { hz: [4, 6], sun: 0.6, add: ['glow', 'rain', 'headphones', 'stars'] }, object: { hz: [5, 7], sun: 0.4, add: ['glow', 'dots', 'rays2', 'grain'] },
};
export const SUITS = { calm: ['ocean', 'field', 'clouds', 'mountains', 'forest', 'flow', 'waves'], dark: ['city', 'street', 'forest', 'space', 'portrait', 'flow'], happy: ['field', 'clouds', 'rays', 'shapes', 'ocean', 'object'], energetic: ['road', 'shapes', 'rays', 'city', 'waves', 'object'], dreamy: ['clouds', 'space', 'flow', 'waves', 'ocean', 'portrait'], romantic: ['ocean', 'portrait', 'field', 'city', 'clouds', 'object'], epic: ['mountains', 'space', 'desert', 'road', 'city'], sad: ['street', 'portrait', 'ocean', 'forest', 'field'] };
export const OBJECTS = ['vinyl', 'headphones', 'microphone', 'speaker', 'cassette', 'heart', 'crown', 'star', 'flower', 'cup', 'bottle', 'phone', 'book', 'camera', 'gamepad', 'sneaker', 'dumbbell', 'leaf', 'house', 'key', 'bulb', 'diamond', 'planet', 'cake'];
export const CAMS = ['push', 'pull', 'left', 'right', 'rise', 'still'], BEATS = ['pulse', 'flash', 'shake', 'soft'], CUTS = ['cut', 'fade', 'wipe'];
