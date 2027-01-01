import { config } from './config.js';

// The website copy Railway builds for each pull request (project web-previews). It plays on staging only.
const PREVIEW_ORIGIN = /^https:\/\/web-web-pr-[1-9][0-9]{0,6}\.up\.railway\.app$/;

/** Origins of the website previews; none in production. */
export const PREVIEW_ORIGINS: RegExp[] = config.NODE_ENV === 'prod' ? [] : [PREVIEW_ORIGIN];

export const isPreviewOrigin = (origin: string): boolean => PREVIEW_ORIGINS.some((allowed) => allowed.test(origin));
