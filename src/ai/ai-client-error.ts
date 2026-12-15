import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Turn a failed AI call into an HttpException the client can show.
 *
 * Plain Errors become a bare "Internal server error" in Nest, so the editor
 * could not tell a proxy outage from a moderation refusal. This keeps
 * HttpExceptions as they are and classifies everything else into a short
 * Chinese message (plus the raw reason outside production).
 * Used by every AI endpoint of AiService.
 */
const CATEGORIES: Array<{ pattern: RegExp; status: HttpStatus; message: string }> = [
  // First: the JSON preview quotes model output, which may contain any word.
  {
    pattern: /LLM JSON preview|in JSON at position|Unexpected token|Unexpected end of JSON|not valid JSON/i,
    status: HttpStatus.BAD_GATEWAY,
    message: 'AI 返回的结果格式异常',
  },
  {
    pattern: /1301|content[_ ]?filter|PROHIBITED_CONTENT|SAFETY|sensitive|内容安全|审核/i,
    status: HttpStatus.BAD_REQUEST,
    message: '内容未通过 AI 服务的安全审核，请换一种描述或换一张图片',
  },
  {
    pattern: /\b429\b|rate.?limit|quota|RESOURCE_EXHAUSTED|速率|频率|限流/i,
    status: HttpStatus.TOO_MANY_REQUESTS,
    message: 'AI 服务当前繁忙（请求过多或额度已用完）',
  },
  {
    pattern: /timed? ?out|timeout|AbortError|aborted|超时/i,
    status: HttpStatus.GATEWAY_TIMEOUT,
    message: 'AI 服务响应超时',
  },
  {
    pattern: /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|fetch failed|socket|TLS|proxy|连不上|网络/i,
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message: 'AI 服务连接失败（网络或代理不通）',
  },
  {
    pattern: /HTTP 5\d\d|\b50[234]\b|UNAVAILABLE|overloaded|服务不可用/i,
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message: 'AI 服务暂时不可用',
  },
];

export function toClientError(error: unknown, options: { refunded?: boolean } = {}): HttpException {
  if (error instanceof HttpException) return error;
  const reason = error instanceof Error ? error.message : String(error);
  const category = CATEGORIES.find((c) => c.pattern.test(reason));
  const status = category?.status ?? HttpStatus.INTERNAL_SERVER_ERROR;
  const parts = [category?.message ?? 'AI 生成失败'];
  if (options.refunded) parts.push('本次积分已退回');
  parts.push('请稍后重试');
  let message = parts.join('，') + '。';
  if (process.env.NODE_ENV !== 'production' && reason) {
    message += `（详情：${reason.replace(/\s+/g, ' ').slice(0, 200)}）`;
  }
  return new HttpException(message, status, { cause: error });
}
