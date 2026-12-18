(() => {
  const requestUrl = input => {
    if (typeof input === 'string')
      return input;
    if (input instanceof URL)
      return input.href;
    return input?.url || '';
  };

  const publishLaunch = (data, url) => {
    if (!data?.context?.extensions || !url)
      return;

    window.postMessage({
      source: 'netacad-solver-interceptor',
      payload: data,
      requestUrl: url,
      referrer: window.location.href
    }, '*');
  };

  const publishComponentsUrl = url => {
    if (!url || !/\/components\.json(?:[?#]|$)/i.test(url))
      return;

    window.postMessage({
      source: 'netacad-solver-components',
      requestUrl: url
    }, '*');
  };

  // XMLHttpRequest
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this._interceptUrl = String(url);
    return originalOpen.apply(this, [method, url, ...rest]);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const url = this._interceptUrl;
    publishComponentsUrl(url);

    if (url && url.includes('/adl/content/launch/')) {
      this.addEventListener('readystatechange', function () {
        if (this.readyState === 4 && this.status === 200) {
          try {
            const data = JSON.parse(this.responseText);
            publishLaunch(data, url);
          } catch (e) {
          }
        }
      });
    }

    try {
      return originalSend.apply(this, args);
    } catch (e) {
    }
  };

  // fetch
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const url = requestUrl(args[0]);
    const response = await originalFetch.apply(this, args);
    publishComponentsUrl(url);

    if (url && url.includes('/adl/content/launch/')) {
      try {
        const clone = response.clone();
        const data = await clone.json();
        publishLaunch(data, url);
      } catch (e) {
      }
    }
    return response;
  };
})();
