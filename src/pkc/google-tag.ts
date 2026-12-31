/** Default Google Tag Manager container packed into every PKC HTML document. */
export const PKC_GTM_ID = "GTM-P24QTH6Q";

export const PKC_GTM_HEAD = `<!-- Google Tag Manager -->
<script async src="https://www.googletagmanager.com/gtm.js?id=${PKC_GTM_ID}"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
  dataLayer.push({ 'gtm.start': new Date().getTime(), event: 'gtm.js' });
</script>
<!-- End Google Tag Manager -->`;

export const PKC_GTM_BODY = `<!-- Google Tag Manager (noscript) -->
<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${PKC_GTM_ID}"
height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>
<!-- End Google Tag Manager (noscript) -->`;

/** Insert the default GTM snippet once. Safe to call on fragments or full documents. */
export function injectPkcGoogleTag(html: string): string {
  const source = html ?? "";
  if (!source.trim() || source.includes(PKC_GTM_ID)) return source;

  let out = source;
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, `<head$1>\n${PKC_GTM_HEAD}`);
  } else if (/<html[^>]*>/i.test(out)) {
    out = out.replace(/<html([^>]*)>/i, `<html$1><head>\n${PKC_GTM_HEAD}\n</head>`);
  } else {
    out = `${PKC_GTM_HEAD}\n${out}`;
  }

  if (/<body[^>]*>/i.test(out)) {
    out = out.replace(/<body([^>]*)>/i, `<body$1>\n${PKC_GTM_BODY}`);
  } else if (!out.includes(PKC_GTM_BODY)) {
    out = `${out}\n${PKC_GTM_BODY}`;
  }
  return out;
}
