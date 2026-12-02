import{a as e}from"./rolldown-runtime-DoHqwKmD.js";import{t}from"./react-BIWPvoLi.js";import{A as n,C as r,O as i,T as a,f as o,k as s,w as c}from"./index-DerCsR3z.js";import{t as l}from"./input-B4nliMXR.js";import{t as u}from"./scroll-area-DQeG8Mow.js";import{Ci as d,En as f,Jn as p,Jt as m,Vi as h,Xt as g,dn as _,fi as v,mr as y,ni as b}from"./vendor-ui-DOUkUuQ8.js";import{t as x}from"./utils-C24ZzTR9.js";import{t as S}from"./jsx-runtime-CH4GLuan.js";var C=e(t(),1),w=S(),T=[{icon:b,text:`How do I use the DAW?`,color:`text-purple-400`},{icon:f,text:`How does distribution work?`,color:`text-blue-400`},{icon:m,text:`Tell me about AI features`,color:`text-amber-400`},{icon:h,text:`How to monetize my music?`,color:`text-green-400`}],E={default:`I'm here to help you get the most out of Max Booster! I can answer questions about the Studio, distribution, social media autopilot, advertising campaigns, marketplace features, and more. What would you like to know?`,daw:`The Max Booster Studio is a full-featured DAW (Digital Audio Workstation) inspired by Studio One. You can:

• Create and manage unlimited projects
• Record audio and MIDI tracks
• Use AI mixing and mastering
• Apply professional effects and plugins
• Export in multiple formats

To get started, click 'Studio' in the sidebar and create a new project!`,distribution:`Max Booster offers unlimited music distribution to 150+ platforms including Spotify, Apple Music, Amazon Music, and more. You keep 100% of your royalties!

To distribute:
1. Go to Distribution in the sidebar
2. Upload your finished track
3. Add metadata (title, artist, cover art)
4. Select platforms
5. Submit for review

Your music will go live within 2-3 business days!`,ai:`Max Booster includes powerful AI features:

• **AI Mix**: Automatic EQ, compression, and spatial positioning
• **AI Master**: Professional loudness optimization and finishing
• **AI Generator**: Create beats and melodies from text descriptions
• **Social Media Autopilot**: 24/7 automated content posting
• **Ad Campaign Autopilot**: Organic growth optimization

All AI is 100% custom-built in-house - no external APIs!`,monetize:`Here's how to monetize your music on Max Booster:

• **Distribution**: Earn streaming royalties (100% yours!)
• **Beat Marketplace**: Sell beats and samples to other artists
• **Licensing**: Offer exclusive and non-exclusive licenses
• **Analytics**: Track revenue and optimize your strategy

The platform handles all payments via Stripe and provides detailed financial reports!`,social:`The Social Media Autopilot runs 24/7 and:

• Automatically posts to Instagram, Twitter, Facebook, YouTube
• Creates engaging content from your music
• Uses AI to optimize posting times
• Analyzes performance metrics
• Grows your audience organically

Just connect your accounts in Settings → Social Media!`,advertising:`The Advertising Autopilot is zero-cost organic growth:

• Creates viral-optimized content
• Posts across all platforms
• A/B tests different strategies
• Learns from your best-performing content
• No ad spend required!

It's like having a marketing team working 24/7 for free!`,marketplace:`The P2P Marketplace lets you:

• Sell beats, samples, and loops
• Offer exclusive and non-exclusive licenses
• Set your own prices
• Get paid via Stripe Connect
• Build a customer base

To start selling, go to Marketplace → List Item and upload your products!`,desktop:`Your desktop apps are ready to download!

As a subscriber, you have access to:
• Windows desktop app
• macOS desktop app
• Linux desktop app

Visit Desktop App in the sidebar to download for your platform. All the same features you love, in a native desktop application!`,analytics:`The Analytics dashboard shows:

• **Streaming Stats**: Real-time plays, listeners, revenue
• **Social Media Performance**: Engagement, growth, best posts
• **Ad Campaign Results**: Reach, conversions, ROI
• **Marketplace Sales**: Revenue, best-sellers, customer insights
• **AI Predictions**: Future trends and recommendations

All your data in one place, updated in real-time!`,settings:`You can customize Max Booster in Settings:

• **Profile**: Update your artist info and branding
• **Social Accounts**: Connect Instagram, Twitter, Facebook, YouTube
• **Distribution**: Manage your label and artist profiles
• **Billing**: View subscription and payment methods
• **Notifications**: Control email and push notifications

Click the gear icon in the sidebar to access Settings!`};function D(){let{user:e}=o(),[t,f]=(0,C.useState)(!1),[m,h]=(0,C.useState)(!1),[b,S]=(0,C.useState)([]),[D,O]=(0,C.useState)(``),[k,A]=(0,C.useState)(!1),j=(0,C.useRef)(null);(0,C.useEffect)(()=>{j.current&&(j.current.scrollTop=j.current.scrollHeight)},[b]),(0,C.useEffect)(()=>{if(t&&b.length===0){let t={id:`1`,role:`assistant`,content:`Hey ${e.username||e.firstName||`there`}! 👋 I'm Max, your personal AI assistant. I'm here to help you navigate Max Booster and grow your music career. What can I help you with today?`,timestamp:new Date};S([t])}},[t,e]);let M=e=>{let t=e.toLowerCase();return t.includes(`daw`)||t.includes(`studio`)||t.includes(`record`)||t.includes(`mix`)?E.daw:t.includes(`distribution`)||t.includes(`distribute`)||t.includes(`spotify`)||t.includes(`apple music`)?E.distribution:t.includes(`ai`)||t.includes(`artificial intelligence`)?E.ai:t.includes(`monetize`)||t.includes(`money`)||t.includes(`earn`)||t.includes(`revenue`)?E.monetize:t.includes(`social`)||t.includes(`instagram`)||t.includes(`twitter`)||t.includes(`facebook`)?E.social:t.includes(`advertising`)||t.includes(`ad`)||t.includes(`marketing`)||t.includes(`growth`)?E.advertising:t.includes(`marketplace`)||t.includes(`sell`)||t.includes(`beats`)?E.marketplace:t.includes(`desktop`)||t.includes(`download`)||t.includes(`app`)?E.desktop:t.includes(`analytics`)||t.includes(`stats`)||t.includes(`data`)||t.includes(`metrics`)?E.analytics:t.includes(`settings`)||t.includes(`account`)||t.includes(`profile`)||t.includes(`preferences`)?E.settings:E.default},N=e=>{let t=e||D.trim();if(!t)return;let n={id:Date.now().toString(),role:`user`,content:t,timestamp:new Date};S(e=>[...e,n]),O(``),A(!0),setTimeout(()=>{let e={id:(Date.now()+1).toString(),role:`assistant`,content:M(t),timestamp:new Date};S(t=>[...t,e]),A(!1)},800)},P=e=>{N(e.text)},F=e?.username||e?.firstName||`User`,I=e?.subscriptionTier||`free`;return t?(0,w.jsx)(`div`,{className:x(`fixed bottom-20 lg:bottom-6 right-2 sm:right-6 z-[45] transition-all duration-200`,m?`w-[calc(100vw-1rem)] sm:w-80`:`w-[calc(100vw-1rem)] sm:w-96`),children:(0,w.jsxs)(c,{className:`shadow-2xl border-2 border-cyan-500/20 bg-[#1a1a1a]`,children:[(0,w.jsx)(i,{className:`bg-gradient-to-r from-cyan-500/10 to-blue-500/10 border-b border-cyan-500/20 p-4`,children:(0,w.jsxs)(`div`,{className:`flex items-center justify-between`,children:[(0,w.jsxs)(s,{className:`flex items-center gap-2 text-white`,children:[(0,w.jsx)(`div`,{className:`h-8 w-8 rounded-full bg-gradient-to-r from-cyan-500 to-blue-500 flex items-center justify-center`,children:(0,w.jsx)(p,{className:`h-4 w-4 text-white`})}),(0,w.jsxs)(`div`,{className:`flex-1`,children:[(0,w.jsx)(`div`,{className:`text-sm font-semibold`,children:`Max`}),(0,w.jsxs)(`div`,{className:`text-xs text-gray-400 font-normal flex items-center gap-1`,children:[(0,w.jsx)(_,{className:`h-3 w-3`}),F,I!==`free`&&(0,w.jsx)(r,{variant:`outline`,className:`ml-1 text-[10px] px-1 py-0 h-4 border-cyan-500/30 text-cyan-400`,children:I})]})]})]}),(0,w.jsxs)(`div`,{className:`flex items-center gap-1`,children:[(0,w.jsx)(n,{variant:`ghost`,size:`sm`,className:`h-8 w-8 p-0 text-gray-400 hover:text-white`,onClick:()=>h(!m),children:m?(0,w.jsx)(d,{className:`h-4 w-4`}):(0,w.jsx)(v,{className:`h-4 w-4`})}),(0,w.jsx)(n,{variant:`ghost`,size:`sm`,className:`h-8 w-8 p-0 text-gray-400 hover:text-white`,onClick:()=>f(!1),children:(0,w.jsx)(g,{className:`h-4 w-4`})})]})]})}),!m&&(0,w.jsxs)(a,{className:`p-0`,children:[(0,w.jsx)(u,{ref:j,className:`h-96 p-4`,children:(0,w.jsxs)(`div`,{className:`space-y-4`,children:[b.map(e=>(0,w.jsx)(`div`,{className:x(`flex`,e.role===`user`?`justify-end`:`justify-start`),children:(0,w.jsx)(`div`,{className:x(`max-w-[80%] rounded-lg px-4 py-2 whitespace-pre-wrap`,e.role===`user`?`bg-gradient-to-r from-cyan-500 to-blue-500 text-white`:`bg-[#252525] text-gray-100 border border-gray-700`),children:e.content})},e.id)),k&&(0,w.jsx)(`div`,{className:`flex justify-start`,children:(0,w.jsx)(`div`,{className:`bg-[#252525] text-gray-100 border border-gray-700 rounded-lg px-4 py-2`,children:(0,w.jsxs)(`div`,{className:`flex space-x-2`,children:[(0,w.jsx)(`div`,{className:`w-2 h-2 bg-cyan-400 rounded-full animate-bounce`,style:{animationDelay:`0ms`}}),(0,w.jsx)(`div`,{className:`w-2 h-2 bg-cyan-400 rounded-full animate-bounce`,style:{animationDelay:`150ms`}}),(0,w.jsx)(`div`,{className:`w-2 h-2 bg-cyan-400 rounded-full animate-bounce`,style:{animationDelay:`300ms`}})]})})}),b.length===1&&!k&&(0,w.jsx)(`div`,{className:`grid grid-cols-1 gap-2 mt-4`,children:T.map((e,t)=>(0,w.jsxs)(n,{variant:`outline`,size:`sm`,className:`justify-start text-left h-auto py-2 px-3 border-gray-700 hover:border-cyan-500/50 hover:bg-cyan-500/10`,onClick:()=>P(e),children:[(0,w.jsx)(e.icon,{className:x(`h-4 w-4 mr-2 flex-shrink-0`,e.color)}),(0,w.jsx)(`span`,{className:`text-xs text-gray-300`,children:e.text})]},t))})]})}),(0,w.jsxs)(`div`,{className:`border-t border-gray-700 p-4`,children:[(0,w.jsxs)(`div`,{className:`flex items-center gap-2`,children:[(0,w.jsx)(l,{value:D,onChange:e=>O(e.target.value),onKeyPress:e=>e.key===`Enter`&&N(),placeholder:`Ask me anything...`,className:`flex-1 bg-[#252525] border-gray-700 text-white placeholder:text-gray-500`}),(0,w.jsx)(n,{onClick:()=>N(),disabled:!D.trim(),size:`sm`,className:`bg-gradient-to-r from-cyan-500 to-blue-500 hover:from-cyan-600 hover:to-blue-600`,children:(0,w.jsx)(y,{className:`h-4 w-4`})})]}),(0,w.jsx)(`div`,{className:`mt-2 text-xs text-gray-500 text-center`,children:`Personalized AI help • Available 24/7`})]})]})]})}):(0,w.jsxs)(`div`,{className:`fixed bottom-20 lg:bottom-6 right-4 sm:right-6 z-[45]`,children:[(0,w.jsx)(n,{onClick:()=>f(!0),size:`lg`,className:`h-14 w-14 rounded-full bg-gradient-to-r from-cyan-500 to-blue-500 hover:from-cyan-600 hover:to-blue-600 shadow-lg hover:shadow-xl transition-all duration-200 group`,"data-testid":`ai-assistant-bubble-personalized`,children:(0,w.jsx)(p,{className:`h-6 w-6 text-white group-hover:scale-110 transition-transform`})}),(0,w.jsx)(`div`,{className:`absolute -top-2 -right-2 h-4 w-4 bg-green-500 rounded-full border-2 border-white animate-pulse`})]})}export{D as AIAssistantPersonalized};