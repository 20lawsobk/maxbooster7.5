// What people type. `want` is what a careful reader takes from the sentence; the film is held against it.
const T = 9 / 16, W = 16 / 9;
export const BRIEFS = [
  { id: 'pack', text: 'TikTok promo for my trap beat pack "Midnight Sleeve", 20% off until Friday, 15 seconds', want: { topic: 'Midnight Sleeve', facts: ['20% off', 'Friday'], seconds: 15, shape: T, style: 'trap' } },
  { id: 'single', text: 'Instagram reel announcing my new single "Glass Harbor" by Nova Reyes, dreamy, out January 9', want: { topic: 'Glass Harbor', name: 'Nova Reyes', facts: ['January 9'], shape: T } },
  { id: 'mix', text: 'YouTube ad for my mixing and mastering service, 16 seconds, confident', want: { topic: 'mixing and mastering', seconds: 16, shape: W } },
  { id: 'drill', text: '10 second TikTok video for my drill beat "Cold Index" at 142 bpm, no voice', want: { topic: 'Cold Index', seconds: 10, shape: T, bpm: 142, style: 'drill', voice: false } },
  { id: 'shoes', text: 'Facebook ad for handmade leather sneakers by Ember & Oak, calm and classy, 14 seconds', want: { topic: 'leather sneakers', name: 'Ember & Oak', seconds: 14, shape: 4 / 5 } },
];
export const HELD = [
  { id: 'h-lofi', text: 'Lo-fi study playlist teaser "Paper Lamps" for Instagram stories, calm, 12 seconds', want: { topic: 'Paper Lamps', seconds: 12, shape: T, style: 'lofi' } },
  { id: 'h-tour', text: 'Short video for my tour "Low Tide" by Mara Quill, tickets on sale March 3, epic', want: { topic: 'Low Tide', name: 'Mara Quill', facts: ['March 3'], shape: T } },
  { id: 'h-app', text: 'YouTube ad for a budgeting app called Pennywise Garden, happy, 15 seconds', want: { topic: 'Pennywise Garden', seconds: 15, shape: W } },
  { id: 'h-house', text: 'Reel for my house track "Second Sun" at 124 bpm, energetic, 12 seconds, no voice', want: { topic: 'Second Sun', seconds: 12, shape: T, bpm: 124, style: 'house', voice: false } },
  { id: 'h-coffee', text: 'Facebook video ad for Tin Roof Coffee, free shipping this week, 13 seconds', want: { topic: 'Tin Roof Coffee', facts: ['free shipping', 'this week'], seconds: 13, shape: 4 / 5 } },
];
