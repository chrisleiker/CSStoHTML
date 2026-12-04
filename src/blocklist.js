// Hosts that only exist to track, advertise or fingerprint.
// Any request to these (or their subdomains) is answered with an empty 204.
const BLOCKED = [
  'google-analytics.com', 'googletagmanager.com', 'googletagservices.com',
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'adservice.google.com',
  'connect.facebook.net', 'facebook.com/tr', 'analytics.twitter.com', 'ads-twitter.com',
  'static.ads-twitter.com', 'bat.bing.com', 'clarity.ms', 'hotjar.com', 'hotjar.io',
  'segment.com', 'segment.io', 'cdn.segment.com', 'mixpanel.com', 'amplitude.com',
  'fullstory.com', 'newrelic.com', 'nr-data.net', 'quantserve.com', 'scorecardresearch.com',
  'chartbeat.com', 'chartbeat.net', 'taboola.com', 'outbrain.com', 'criteo.com', 'criteo.net',
  'adnxs.com', 'rubiconproject.com', 'pubmatic.com', 'openx.net', 'amazon-adsystem.com',
  'moatads.com', 'adsrvr.org', 'krxd.net', 'demdex.net', 'omtrdc.net', 'everesttech.net',
  'bluekai.com', 'rlcdn.com', 'tiqcdn.com', 'optimizely.com', 'onetrust.com', 'cookielaw.org',
  'cookiebot.com', 'trustarc.com', 'privacy-mgmt.com', 'consensu.org', 'sentry.io',
  'branch.io', 'app.link', 'braze.com', 'intercom.io', 'intercomcdn.com', 'snap.licdn.com',
  'px.ads.linkedin.com', 'pinimg.com/ct', 'ct.pinterest.com', 'tiktok.com/i18n/pixel',
  'analytics.tiktok.com', 'yandex.ru/metrika', 'mc.yandex.ru', 'parsely.com', 'parse.ly',
  'permutive.com', 'permutive.app', 'imrworldwide.com', 'cxense.com', 'piano.io',
];

export function isBlocked(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    return false;
  }
  const hostPath = (u.hostname + u.pathname).toLowerCase();
  const host = u.hostname.toLowerCase();
  return BLOCKED.some((b) =>
    b.includes('/') ? hostPath.startsWith(b) || hostPath.includes('.' + b) : host === b || host.endsWith('.' + b)
  );
}
