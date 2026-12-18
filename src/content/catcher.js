import browser from 'webextension-polyfill';

const pathJoin = (...parts) => {
  return parts.filter(p => p).join('/').replace(/([^:]\/)\/+/g, '$1');
};

const isNetAcadUrl = value => {
  try {
    const url = new URL(value, window.location.href);
    return url.protocol === 'https:' && (url.hostname === 'netacad.com' || url.hostname.endsWith('.netacad.com'))
      ? url.href : null;
  } catch (error) {
    return null;
  }
};

const sendComponentsUrl = (url, serviceId = null) => {
  const safeUrl = isNetAcadUrl(url);
  if (!safeUrl)
    return;

  browser.runtime.sendMessage({
    type: 'netacad-solver-interceptor',
    url: safeUrl,
    serviceId
  }).catch(() => {
  });
};

// receive message from intercept.js and send response to background.js
window.addEventListener('message', (e) => {
  if (e.source !== window)
    return;

  if (e.data?.source === 'netacad-solver-components') {
    sendComponentsUrl(e.data.requestUrl);
    return;
  }

  if (e.data?.source !== 'netacad-solver-interceptor')
    return;

  const data = e.data.payload?.context?.extensions;
  if (!data)
    return;

  let serviceId = null;
  try {
    serviceId = new URL(window.top.location.href).searchParams.get('id');
  } catch (error) {
    try { serviceId = new URL(window.location.href).searchParams.get('id'); } catch (ignored) { }
  }

  let lang = null;
  try { lang = new URL(e.data.referrer || window.location.href).searchParams.get('lang'); } catch (error) { }

  const courseName = data['https://www.netacad.com/course/name'];
  if (!courseName)
    return;

  const parts = [
    'https://www.netacad.com/content',
    courseName,
    data['https://www.netacad.com/schema/version'] || '1.0',
    'courses/content/final-exam-ilt',
    lang || 'en-US',
    'components.json'
  ];

  sendComponentsUrl(pathJoin(...parts), serviceId);
});
