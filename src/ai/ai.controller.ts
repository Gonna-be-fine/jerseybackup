import { Body, Controller, Post, Request, UseGuards, UnauthorizedException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AiService } from './ai.service';
import { AiDesignDto } from './dto/ai-design.dto';
import { AiLogoDto } from './dto/ai-logo.dto';
import { AiModelPreviewDto } from './dto/ai-model-preview.dto';
import { AiPatternGenerateDto } from './dto/ai-pattern-generate.dto';

@ApiTags('AI')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('ai')
export class AiController {
  constructor(private readonly aiService: AiService) {}

  @Post('design')
  generateDesign(@Request() req, @Body() dto: AiDesignDto) {
    return this.aiService.generateDesign(this.getAuthenticatedUserId(req), dto);
  }

  @Post('patterns/generate')
  generatePattern(@Request() req, @Body() dto: AiPatternGenerateDto) {
    return this.aiService.generatePattern(this.getAuthenticatedUserId(req), dto);
  }

  @Post('logo')
  generateLogo(@Request() req, @Body() dto: AiLogoDto) {
    return this.aiService.generateLogo(this.getAuthenticatedUserId(req), dto);
  }

  @Post('model-preview')
  generateModelPreview(@Request() req, @Body() dto: AiModelPreviewDto) {
    return this.aiService.generateModelPreview(this.getAuthenticatedUserId(req), dto);
  }
  private getAuthenticatedUserId(req: { user?: { id?: number } }): number {
    if (!req.user?.id) {
      throw new UnauthorizedException(
        '未获取到登录用户信息，请先登录，并在 Swagger 的 Authorize 中设置 access_token。',
      );
    }
    return req.user.id;
  }
}
