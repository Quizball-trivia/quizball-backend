import '../../http/openapi/zod-init.js';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import {
  podcastQuizAnswerBodySchema, podcastQuizBoardSchema, podcastQuizOverviewSchema, podcastQuizParamSchema,
  podcastQuizQuestionBodySchema, podcastQuizQuestionSchema, podcastQuizResultSchema,
} from './podcast-quiz.schemas.js';

export function registerPodcastQuizOpenApi(registry: OpenAPIRegistry): void {
  const shared = { tags: ['PodcastQuiz'], pathParams: podcastQuizParamSchema };
  const missing = { 404: { description: 'No such quiz, or it is not open', schema: errorResponseSchema } };
  const played = {
    ...missing,
    401: { description: 'Not authenticated', schema: errorResponseSchema },
    409: { description: 'Not the player\'s next or open question', schema: errorResponseSchema },
  };
  registerEndpoint(registry, {
    ...shared, method: 'get', path: '/api/v1/podcast-quiz/{slug}',
    summary: 'A podcast quiz: its size, how many finished it, and the signed-in caller\'s own run',
    responses: { 200: { description: 'The quiz', schema: podcastQuizOverviewSchema.openapi('PodcastQuizOverview') }, ...missing },
  });
  registerEndpoint(registry, {
    ...shared, method: 'get', path: '/api/v1/podcast-quiz/{slug}/leaderboard',
    summary: 'Finished players: most right answers, then the fastest',
    responses: { 200: { description: 'Top 100 and the caller\'s own place', schema: podcastQuizBoardSchema.openapi('PodcastQuizBoard') }, ...missing },
  });
  registerEndpoint(registry, {
    ...shared, method: 'post', path: '/api/v1/podcast-quiz/{slug}/question',
    summary: 'Open the next question (index 0 starts the one attempt); its clock runs from the first call',
    security: [{ bearerAuth: [] }], body: podcastQuizQuestionBodySchema,
    responses: { 200: { description: 'The open question and the time left', schema: podcastQuizQuestionSchema.openapi('PodcastQuizQuestion') }, ...played },
  });
  registerEndpoint(registry, {
    ...shared, method: 'post', path: '/api/v1/podcast-quiz/{slug}/answer',
    summary: 'Answer the open question; replies with the result, the right answer and its clip',
    security: [{ bearerAuth: [] }], body: podcastQuizAnswerBodySchema,
    responses: { 200: { description: 'The result', schema: podcastQuizResultSchema.openapi('PodcastQuizResult') }, ...played },
  });
}
