import { BadRequestException, Body, Controller, Get, Param, ParseIntPipe, Post, Query, Request, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { DesignChatService } from './design-chat.service';
import { DesignEditService } from './design-edit.service';
import { AiChatDto, AiRevertDto } from './dto/ai-chat.dto';
import { AiDesignEditDto } from './dto/ai-design-edit.dto';
import { ProgressHub } from './progress-hub';

type AuthRequest = { user?: { id?: number }; on?: (event: 'close', listener: () => void) => void };

const HEARTBEAT_MS = 15_000;

@ApiTags('AI')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('ai')
export class ConversationController {
  constructor(
    private readonly designEdit: DesignEditService,
    private readonly designChat: DesignChatService,
    private readonly progress: ProgressHub,
  ) {}

  @Post('chat')
  @ApiOperation({
    summary: 'AI 对话设计（一条消息）',
    description: [
      '后端判断意图并执行：edit 局部修改 / design 按描述设计 / realize 按上传图片设计 / concept 出参考图 / select_concept 按选中的参考图还原 / undo 撤销 / revert 回到第 N 版 / chat 只回答。',
      '每一步改动都存成一个新版本（完整快照）；documents 返回改动后的全部部件文档，前端按 changedPieces 重新渲染。',
      '扣分沿用各功能：修改 2 分 + logo 图片 8 分/张；设计 / 按图设计 / 参考图沿用原有积分；撤销、回退、问答免费。',
      'baseVersion 与服务端当前版本不一致时返回 409；同一会话同时只处理一条消息（409）；clientMessageId 重复提交返回同一结果。',
    ].join('\n'),
  })
  chat(@Request() req: AuthRequest, @Body() dto: AiChatDto) {
    return this.designChat.chat(this.userIdOf(req), dto);
  }

  /**
   * Server-Sent Events for one /ai/chat request (same clientMessageId). Open
   * it before or right after posting: buffered events are replayed. Events
   * (JSON in data:): state {running, finished} first, then progress {text},
   * then exactly one done {result} (same body as the POST) or error {message}.
   * Finished results stay available for 10 minutes, so a client whose POST
   * connection broke can still collect its reply. Raw response on purpose:
   * the global TransformInterceptor must not wrap stream frames.
   */
  @Get('chat/progress/:clientMessageId')
  @ApiOperation({ summary: 'AI 对话进度推送（SSE），用 /ai/chat 的 clientMessageId 订阅' })
  stream(@Request() req: AuthRequest, @Param('clientMessageId') clientMessageId: string, @Res() res: Response) {
    const userId = this.userIdOf(req);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(clientMessageId)) throw new BadRequestException('clientMessageId 格式不正确。');

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // nginx: do not buffer the stream
    res.flushHeaders?.();

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    };
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    const unsubscribe = this.progress.subscribe(ProgressHub.keyOf(userId, clientMessageId), (payload, final) => {
      if (closed) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (final) setImmediate(close);
    });
    req.on?.('close', close);
  }

  @Get('conversations/latest')
  @ApiOperation({ summary: '某个编辑页面最近的对话（刷新后恢复用），没有时返回 null' })
  latest(@Request() req: AuthRequest, @Query('productKey') productKey = '') {
    return this.designChat.latest(this.userIdOf(req), productKey);
  }

  @Get('conversations/:id')
  @ApiOperation({ summary: '会话详情：消息、版本列表、当前各部件文档' })
  detail(@Request() req: AuthRequest, @Param('id') id: string) {
    return this.designChat.detail(this.userIdOf(req), id);
  }

  @Get('conversations/:id/versions/:version')
  @ApiOperation({ summary: '取某个版本的快照' })
  version(@Request() req: AuthRequest, @Param('id') id: string, @Param('version', ParseIntPipe) version: number) {
    return this.designChat.version(this.userIdOf(req), id, version);
  }

  @Post('conversations/:id/revert')
  @ApiOperation({ summary: '回到某个版本（生成一个新版本，不删历史，不扣分）' })
  revert(@Request() req: AuthRequest, @Param('id') id: string, @Body() dto: AiRevertDto) {
    return this.designChat.revert(this.userIdOf(req), id, dto.version);
  }

  @Post('conversations/:id/archive')
  @ApiOperation({ summary: '结束这段对话（开始新对话时调用）' })
  archive(@Request() req: AuthRequest, @Param('id') id: string) {
    return this.designChat.archive(this.userIdOf(req), id);
  }

  @Post('design-edit')
  @ApiOperation({
    summary: 'AI 对话式增量修改（单个部件）',
    description: [
      '在当前设计文档上做最小改动：加/删/改图形、文字、logo、颜色。不会重做整件，也不会根据上衣重建裤子。',
      '返回 status：done（已修改）/ clarify（需要追问，见 result.question，不扣分）/ unchanged（没有改动，不扣分）。',
      '扣分：每次修改 2 分，每生成一张 logo 图片另扣 8 分（生成失败自动退回）。',
      '前端拿到 result.designDocumentV2 后整体重新应用到该部件；result.focusLayerIds 下一轮原样传回。',
    ].join('\n'),
  })
  edit(@Request() req: AuthRequest, @Body() dto: AiDesignEditDto) {
    return this.designEdit.runForUser(this.userIdOf(req), dto);
  }

  private userIdOf(req: AuthRequest): number {
    if (!req.user?.id) throw new UnauthorizedException('未获取到登录用户信息，请先登录。');
    return req.user.id;
  }
}
