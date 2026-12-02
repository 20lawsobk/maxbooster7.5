import{a as e}from"./rolldown-runtime-DoHqwKmD.js";import{u as t,y as n}from"./vendor-react-BFvA_hv7.js";import{t as r}from"./button-BKHDAZPo.js";import{a as i,n as a,o,t as s}from"./card-NOb8b4WB.js";import{t as c}from"./input-FQeb0t4W.js";import{t as l}from"./scroll-area-C30ppENO.js";import{t as u}from"./badge-DKLk7Wcr.js";import{Ci as d,En as f,Jn as p,Jt as m,Vi as h,Xt as g,dn as _,fi as v,mr as y,ni as b}from"./vendor-ui-DMAI_H4Q.js";import{s as x}from"./index-B57w5rTD.js";import{t as S}from"./utils-K_VR5gVX.js";var C=e(n(),1),w=t(),T=`/home/runner/workspace/client/src/components/support/AIAssistantPersonalized.tsx`,E=[{icon:b,text:`How do I use the DAW?`,color:`text-purple-400`},{icon:f,text:`How does distribution work?`,color:`text-blue-400`},{icon:m,text:`Tell me about AI features`,color:`text-amber-400`},{icon:h,text:`How to monetize my music?`,color:`text-green-400`}],D={default:`I'm here to help you get the most out of Max Booster! I can answer questions about the Studio, distribution, social media autopilot, advertising campaigns, marketplace features, and more. What would you like to know?`,daw:`The Max Booster Studio is a full-featured DAW (Digital Audio Workstation) inspired by Studio One. You can:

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

Click the gear icon in the sidebar to access Settings!`};function O(){let{user:e}=x(),[t,n]=(0,C.useState)(!1),[f,m]=(0,C.useState)(!1),[h,b]=(0,C.useState)([]),[O,k]=(0,C.useState)(``),[A,j]=(0,C.useState)(!1),M=(0,C.useRef)(null);(0,C.useEffect)(()=>{M.current&&(M.current.scrollTop=M.current.scrollHeight)},[h]),(0,C.useEffect)(()=>{if(t&&h.length===0){let t={id:`1`,role:`assistant`,content:`Hey ${e.username||e.firstName||`there`}! 👋 I'm Max, your personal AI assistant. I'm here to help you navigate Max Booster and grow your music career. What can I help you with today?`,timestamp:new Date};b([t])}},[t,e]);let N=e=>{let t=e.toLowerCase();return t.includes(`daw`)||t.includes(`studio`)||t.includes(`record`)||t.includes(`mix`)?D.daw:t.includes(`distribution`)||t.includes(`distribute`)||t.includes(`spotify`)||t.includes(`apple music`)?D.distribution:t.includes(`ai`)||t.includes(`artificial intelligence`)?D.ai:t.includes(`monetize`)||t.includes(`money`)||t.includes(`earn`)||t.includes(`revenue`)?D.monetize:t.includes(`social`)||t.includes(`instagram`)||t.includes(`twitter`)||t.includes(`facebook`)?D.social:t.includes(`advertising`)||t.includes(`ad`)||t.includes(`marketing`)||t.includes(`growth`)?D.advertising:t.includes(`marketplace`)||t.includes(`sell`)||t.includes(`beats`)?D.marketplace:t.includes(`desktop`)||t.includes(`download`)||t.includes(`app`)?D.desktop:t.includes(`analytics`)||t.includes(`stats`)||t.includes(`data`)||t.includes(`metrics`)?D.analytics:t.includes(`settings`)||t.includes(`account`)||t.includes(`profile`)||t.includes(`preferences`)?D.settings:D.default},P=e=>{let t=e||O.trim();if(!t)return;let n={id:Date.now().toString(),role:`user`,content:t,timestamp:new Date};b(e=>[...e,n]),k(``),j(!0),setTimeout(()=>{let e={id:(Date.now()+1).toString(),role:`assistant`,content:N(t),timestamp:new Date};b(t=>[...t,e]),j(!1)},800)},F=e=>{P(e.text)},I=e?.username||e?.firstName||`User`,L=e?.subscriptionTier||`free`;return t?(0,w.jsxDEV)(`div`,{className:S(`fixed bottom-20 lg:bottom-6 right-2 sm:right-6 z-[45] transition-all duration-200`,f?`w-[calc(100vw-1rem)] sm:w-80`:`w-[calc(100vw-1rem)] sm:w-96`),children:(0,w.jsxDEV)(s,{className:`shadow-2xl border-2 border-cyan-500/20 bg-[#1a1a1a]`,children:[(0,w.jsxDEV)(i,{className:`bg-gradient-to-r from-cyan-500/10 to-blue-500/10 border-b border-cyan-500/20 p-4`,children:(0,w.jsxDEV)(`div`,{className:`flex items-center justify-between`,children:[(0,w.jsxDEV)(o,{className:`flex items-center gap-2 text-white`,children:[(0,w.jsxDEV)(`div`,{className:`h-8 w-8 rounded-full bg-gradient-to-r from-cyan-500 to-blue-500 flex items-center justify-center`,children:(0,w.jsxDEV)(p,{className:`h-4 w-4 text-white`},void 0,!1,{fileName:T,lineNumber:249,columnNumber:17},this)},void 0,!1,{fileName:T,lineNumber:248,columnNumber:15},this),(0,w.jsxDEV)(`div`,{className:`flex-1`,children:[(0,w.jsxDEV)(`div`,{className:`text-sm font-semibold`,children:`Max`},void 0,!1,{fileName:T,lineNumber:252,columnNumber:17},this),(0,w.jsxDEV)(`div`,{className:`text-xs text-gray-400 font-normal flex items-center gap-1`,children:[(0,w.jsxDEV)(_,{className:`h-3 w-3`},void 0,!1,{fileName:T,lineNumber:254,columnNumber:19},this),I,L!==`free`&&(0,w.jsxDEV)(u,{variant:`outline`,className:`ml-1 text-[10px] px-1 py-0 h-4 border-cyan-500/30 text-cyan-400`,children:L},void 0,!1,{fileName:T,lineNumber:257,columnNumber:21},this)]},void 0,!0,{fileName:T,lineNumber:253,columnNumber:17},this)]},void 0,!0,{fileName:T,lineNumber:251,columnNumber:15},this)]},void 0,!0,{fileName:T,lineNumber:247,columnNumber:13},this),(0,w.jsxDEV)(`div`,{className:`flex items-center gap-1`,children:[(0,w.jsxDEV)(r,{variant:`ghost`,size:`sm`,className:`h-8 w-8 p-0 text-gray-400 hover:text-white`,onClick:()=>m(!f),children:f?(0,w.jsxDEV)(d,{className:`h-4 w-4`},void 0,!1,{fileName:T,lineNumber:275,columnNumber:19},this):(0,w.jsxDEV)(v,{className:`h-4 w-4`},void 0,!1,{fileName:T,lineNumber:277,columnNumber:19},this)},void 0,!1,{fileName:T,lineNumber:268,columnNumber:15},this),(0,w.jsxDEV)(r,{variant:`ghost`,size:`sm`,className:`h-8 w-8 p-0 text-gray-400 hover:text-white`,onClick:()=>n(!1),children:(0,w.jsxDEV)(g,{className:`h-4 w-4`},void 0,!1,{fileName:T,lineNumber:286,columnNumber:17},this)},void 0,!1,{fileName:T,lineNumber:280,columnNumber:15},this)]},void 0,!0,{fileName:T,lineNumber:267,columnNumber:13},this)]},void 0,!0,{fileName:T,lineNumber:246,columnNumber:11},this)},void 0,!1,{fileName:T,lineNumber:245,columnNumber:9},this),!f&&(0,w.jsxDEV)(a,{className:`p-0`,children:[(0,w.jsxDEV)(l,{ref:M,className:`h-96 p-4`,children:(0,w.jsxDEV)(`div`,{className:`space-y-4`,children:[h.map(e=>(0,w.jsxDEV)(`div`,{className:S(`flex`,e.role===`user`?`justify-end`:`justify-start`),children:(0,w.jsxDEV)(`div`,{className:S(`max-w-[80%] rounded-lg px-4 py-2 whitespace-pre-wrap`,e.role===`user`?`bg-gradient-to-r from-cyan-500 to-blue-500 text-white`:`bg-[#252525] text-gray-100 border border-gray-700`),children:e.content},void 0,!1,{fileName:T,lineNumber:304,columnNumber:21},this)},e.id,!1,{fileName:T,lineNumber:297,columnNumber:19},this)),A&&(0,w.jsxDEV)(`div`,{className:`flex justify-start`,children:(0,w.jsxDEV)(`div`,{className:`bg-[#252525] text-gray-100 border border-gray-700 rounded-lg px-4 py-2`,children:(0,w.jsxDEV)(`div`,{className:`flex space-x-2`,children:[(0,w.jsxDEV)(`div`,{className:`w-2 h-2 bg-cyan-400 rounded-full animate-bounce`,style:{animationDelay:`0ms`}},void 0,!1,{fileName:T,lineNumber:321,columnNumber:25},this),(0,w.jsxDEV)(`div`,{className:`w-2 h-2 bg-cyan-400 rounded-full animate-bounce`,style:{animationDelay:`150ms`}},void 0,!1,{fileName:T,lineNumber:325,columnNumber:25},this),(0,w.jsxDEV)(`div`,{className:`w-2 h-2 bg-cyan-400 rounded-full animate-bounce`,style:{animationDelay:`300ms`}},void 0,!1,{fileName:T,lineNumber:329,columnNumber:25},this)]},void 0,!0,{fileName:T,lineNumber:320,columnNumber:23},this)},void 0,!1,{fileName:T,lineNumber:319,columnNumber:21},this)},void 0,!1,{fileName:T,lineNumber:318,columnNumber:19},this),h.length===1&&!A&&(0,w.jsxDEV)(`div`,{className:`grid grid-cols-1 gap-2 mt-4`,children:E.map((e,t)=>(0,w.jsxDEV)(r,{variant:`outline`,size:`sm`,className:`justify-start text-left h-auto py-2 px-3 border-gray-700 hover:border-cyan-500/50 hover:bg-cyan-500/10`,onClick:()=>F(e),children:[(0,w.jsxDEV)(e.icon,{className:S(`h-4 w-4 mr-2 flex-shrink-0`,e.color)},void 0,!1,{fileName:T,lineNumber:348,columnNumber:25},this),(0,w.jsxDEV)(`span`,{className:`text-xs text-gray-300`,children:e.text},void 0,!1,{fileName:T,lineNumber:354,columnNumber:25},this)]},t,!0,{fileName:T,lineNumber:341,columnNumber:23},this))},void 0,!1,{fileName:T,lineNumber:339,columnNumber:19},this)]},void 0,!0,{fileName:T,lineNumber:295,columnNumber:15},this)},void 0,!1,{fileName:T,lineNumber:294,columnNumber:13},this),(0,w.jsxDEV)(`div`,{className:`border-t border-gray-700 p-4`,children:[(0,w.jsxDEV)(`div`,{className:`flex items-center gap-2`,children:[(0,w.jsxDEV)(c,{value:O,onChange:e=>k(e.target.value),onKeyPress:e=>e.key===`Enter`&&P(),placeholder:`Ask me anything...`,className:`flex-1 bg-[#252525] border-gray-700 text-white placeholder:text-gray-500`},void 0,!1,{fileName:T,lineNumber:366,columnNumber:17},this),(0,w.jsxDEV)(r,{onClick:()=>P(),disabled:!O.trim(),size:`sm`,className:`bg-gradient-to-r from-cyan-500 to-blue-500 hover:from-cyan-600 hover:to-blue-600`,children:(0,w.jsxDEV)(y,{className:`h-4 w-4`},void 0,!1,{fileName:T,lineNumber:379,columnNumber:19},this)},void 0,!1,{fileName:T,lineNumber:373,columnNumber:17},this)]},void 0,!0,{fileName:T,lineNumber:365,columnNumber:15},this),(0,w.jsxDEV)(`div`,{className:`mt-2 text-xs text-gray-500 text-center`,children:`Personalized AI help • Available 24/7`},void 0,!1,{fileName:T,lineNumber:382,columnNumber:15},this)]},void 0,!0,{fileName:T,lineNumber:364,columnNumber:13},this)]},void 0,!0,{fileName:T,lineNumber:293,columnNumber:11},this)]},void 0,!0,{fileName:T,lineNumber:244,columnNumber:7},this)},void 0,!1,{fileName:T,lineNumber:236,columnNumber:5},this):(0,w.jsxDEV)(`div`,{className:`fixed bottom-20 lg:bottom-6 right-4 sm:right-6 z-[45]`,children:[(0,w.jsxDEV)(r,{onClick:()=>n(!0),size:`lg`,className:`h-14 w-14 rounded-full bg-gradient-to-r from-cyan-500 to-blue-500 hover:from-cyan-600 hover:to-blue-600 shadow-lg hover:shadow-xl transition-all duration-200 group`,"data-testid":`ai-assistant-bubble-personalized`,children:(0,w.jsxDEV)(p,{className:`h-6 w-6 text-white group-hover:scale-110 transition-transform`},void 0,!1,{fileName:T,lineNumber:228,columnNumber:11},this)},void 0,!1,{fileName:T,lineNumber:222,columnNumber:9},this),(0,w.jsxDEV)(`div`,{className:`absolute -top-2 -right-2 h-4 w-4 bg-green-500 rounded-full border-2 border-white animate-pulse`},void 0,!1,{fileName:T,lineNumber:230,columnNumber:9},this)]},void 0,!0,{fileName:T,lineNumber:221,columnNumber:7},this)}export{O as AIAssistantPersonalized};