import { ComfyUiProvider } from './comfyui.provider';

describe('ComfyUiProvider.editImage', () => {
  const env = { ...process.env };
  afterAll(() => { process.env = env; });

  it('uploads the reference, inserts an ImageCrop node and sets prompt/size', async () => {
    Object.assign(process.env, {
      COMFYUI_EDIT_WORKFLOW_PATH: 'workflows/flux2-klein-4b-edit-api.json',
      COMFYUI_PROMPT_NODE_ID: '76', COMFYUI_PROMPT_INPUT: 'value',
      COMFYUI_NEGATIVE_PROMPT_NODE_ID: '75:67', COMFYUI_NEGATIVE_PROMPT_INPUT: 'text',
      COMFYUI_SEED_NODE_ID: '75:73', COMFYUI_SEED_INPUT: 'noise_seed',
      COMFYUI_WIDTH_NODE_ID: '75:68', COMFYUI_WIDTH_INPUT: 'value',
      COMFYUI_HEIGHT_NODE_ID: '75:69', COMFYUI_HEIGHT_INPUT: 'value',
    });
    const provider = new ComfyUiProvider() as any;
    provider.request = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ name: 'jersey-ref.png' }) });
    let submitted: Record<string, any> = {};
    provider.executeWorkflow = jest.fn(async (_base: string, workflow: Record<string, any>) => {
      submitted = workflow;
      return 'data:image/png;base64,AAAA';
    });

    const png = Buffer.alloc(32);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(1000, 16);
    png.writeUInt32BE(500, 20);
    const result = await provider.editImage({
      referenceDataUrl: `data:image/png;base64,${png.toString('base64')}`,
      prompt: 'flatten it',
      negativePrompt: 'no text',
      width: 770,
      height: 1210,
      crop: { x: 0.5, y: 0.2, width: 0.25, height: 0.6 },
    });

    expect(result).toBe('data:image/png;base64,AAAA');
    expect(submitted['80'].inputs.image).toBe('jersey-ref.png');
    expect(submitted['80_crop']).toEqual({ class_type: 'ImageCrop', inputs: { image: ['80', 0], x: 500, y: 100, width: 250, height: 300 } });
    expect(submitted['81'].inputs.image).toEqual(['80_crop', 0]);
    expect(submitted['76'].inputs.value).toBe('flatten it');
    expect(submitted['75:67'].inputs.text).toBe('no text');
    expect(submitted['75:68'].inputs.value).toBe(768);
    expect(submitted['75:69'].inputs.value).toBe(1216);
  });
});
