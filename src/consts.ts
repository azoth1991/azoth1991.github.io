export const SITE_TITLE = 'Azoth';
export const SITE_DESCRIPTION = 'Notes on frontend engineering, creative coding, and thoughtful design.';
export const AUTHOR = 'Azoth';
/** One date format site-wide, e.g. "Aug 29, 2026". UTC so build-machine time zones can't shift the day. */
export const formatDate = (date: Date) => date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
export const BASE_URL = import.meta.env.BASE_URL.replace(/\/$/, '');
