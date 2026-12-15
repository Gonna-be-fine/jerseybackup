import { HttpException, HttpStatus, BadRequestException } from '@nestjs/common';
import { toClientError } from './ai-client-error';

describe('toClientError', () => {
  it('keeps HttpExceptions unchanged', () => {
    const error = new BadRequestException('参考图里没有识别到短裤');
    expect(toClientError(error)).toBe(error);
  });

  it('explains a proxy failure and the refund', () => {
    const result = toClientError(new Error('连不上 Gemini（gemini-3.6-flash，proxy http://127.0.0.1:7890/）：ECONNRESET'), { refunded: true });
    expect(result).toBeInstanceOf(HttpException);
    expect(result.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(result.message).toMatch(/^AI 服务连接失败（网络或代理不通），本次积分已退回，请稍后重试。/);
    expect(result.message).toContain('ECONNRESET');
  });

  it('classifies malformed JSON before words quoted from the model output', () => {
    const result = toClientError(new Error('Expected \',\' in JSON at position 10. LLM JSON preview: {"description":"proxy timeout socket"}'));
    expect(result.getStatus()).toBe(HttpStatus.BAD_GATEWAY);
    expect(result.message).toMatch(/^AI 返回的结果格式异常/);
  });

  it('recognises rate limits, moderation and unknown errors', () => {
    expect(toClientError(new Error('glm HTTP 429: rate limit')).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(toClientError(new Error('code 1301: sensitive content')).getStatus()).toBe(HttpStatus.BAD_REQUEST);
    const unknown = toClientError(new Error('boom'));
    expect(unknown.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(unknown.message).toMatch(/^AI 生成失败，请稍后重试。/);
  });

  it('hides the raw reason in production', () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(toClientError(new Error('ECONNRESET at 127.0.0.1:7890')).message).toBe('AI 服务连接失败（网络或代理不通），请稍后重试。');
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});
