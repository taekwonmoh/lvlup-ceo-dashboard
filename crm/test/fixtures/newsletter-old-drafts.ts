/**
 * Newsletters as the studio saved them before the editor got its new tools: what the old buttons
 * and the browser made. Invented words only. The test beside this file checks that each one is
 * kept, shown and sent exactly as it was.
 */
const IMG_A = '00000000-0000-4000-8000-0000000000a1';
const IMG_B = '00000000-0000-4000-8000-0000000000a2';

export const OLD_DRAFTS: { name: string; brand: 'lvlup' | 'goninja'; locationId: string; html: string }[] = [
  {
    name: 'the LVLUP starter',
    brand: 'lvlup',
    locationId: 'waunakee',
    html: '<h1>This week at LVLUP</h1><p>Hi {first},</p><p>Here is what is coming up at the school. 2027 tuition includes all belt tests.</p><p><a class="nl-btn" href="https://lvlupma.com">See the schedule</a></p><p>See you on the mats.</p>',
  },
  {
    name: 'the Go Ninja starter',
    brand: 'goninja',
    locationId: 'goninjaV',
    html: '<h1>This week at Go Ninja</h1><p>Hi {first},</p><p>Here is what is coming up at the school. Bring water, and arrive a few minutes early so class can start on time.</p><p><a class="nl-btn" href="https://goninja.net">See the schedule</a></p><p>See you on the mats.</p>',
  },
  {
    name: 'bold, italic, a list and a link, as the browser writes them',
    brand: 'lvlup',
    locationId: 'verona',
    html: '<h2>Belt test week</h2><p>Hi {first}, the <b>belt test</b> is on <i>Friday</i>. <strong>Bring</strong> your <em>uniform</em>.</p><ul><li>Arrive early</li><li>Bring water &amp; a towel</li></ul><p>Read the <a href="https://lvlupma.com/events?a=1&amp;b=2">event page</a>.<br>Thank you, {family_last} family.</p>',
  },
  {
    name: 'a picture from the Image button, made Medium and centered',
    brand: 'lvlup',
    locationId: 'eastmad',
    html: `<p>Look at this.</p><p><img src="/v1/newsletters/images/${IMG_A}" alt="" width="480" align="center" data-nl-image="${IMG_A}" style="display:block;margin-left:auto;margin-right:0"></p><p>And this one links out.</p><a href="https://lvlupma.com/"><img src="/v1/newsletters/images/${IMG_B}" alt="Kicks &amp; punches" width="240" align="left" data-nl-image="${IMG_B}"></a>`,
  },
  {
    name: 'centered and right text, a nested list, and spans the browser left behind',
    brand: 'goninja',
    locationId: 'goninjaW',
    html: '<div style="text-align:center">Open gym is back</div><div style="text-align:right"><span style="font-size:14px;color:#6b7280">Saturday at noon</span></div><ol><li>Sign in</li><li>Warm up<ul><li>Jog</li><li>Stretch</li></ul></li></ol><p align="center">See you there&nbsp;soon</p><blockquote>Small steps, every day.</blockquote>',
  },
  {
    name: 'a table and a rule typed in the HTML view',
    brand: 'lvlup',
    locationId: 'deforest',
    html: '<table width="100%"><tbody><tr><td align="left" style="padding:8px;background-color:#f3f4f6">Monday</td><td align="right" colspan="2">Sparring</td></tr></tbody></table><hr><p style="margin:0;line-height:1.4;font-weight:600">Thank you</p><h3>One more thing</h3><p><u>Underlined by hand</u></p>',
  },
  {
    name: 'emoji typed on a phone',
    brand: 'lvlup',
    locationId: 'waunakee',
    html: '<h1>Party time \u{1F389}</h1><p>Hi {first} \u{1F44B}\u{1F3FD} we are proud of you \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} \u{1F1FA}\u{1F1F8} \u2764\uFE0F</p>',
  },
];

export const OLD_DRAFT_PERSON = { first: 'Riley', last: 'Sample', familyLast: 'Sample', name: 'Riley Sample' };
export const OLD_DRAFT_UNSUBSCRIBE = 'https://crm.example.test/v1/unsubscribe?t=sample';
