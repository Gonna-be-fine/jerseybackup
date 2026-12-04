import { Injectable } from '@nestjs/common';
import { tool } from 'langchain';
import { z } from 'zod';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import { JerseyDesignDocument } from '../schemas/jersey-design-document.schema';

export interface JerseyDesignToolContext {
  getDocument(): JerseyDesignDocument;
  setDocument(document: JerseyDesignDocument): void;
}

/**
 * Creates request-scoped LangChain tools. Each tool closes over the context
 * created for one Agent invocation; no mutable design state is stored on this
 * singleton provider, so concurrent users cannot overwrite each other's work.
 */
@Injectable()
export class JerseyDesignStateTools {
  constructor(private readonly state: JerseyDesignStateService) {}

  getLangChainTools(context: JerseyDesignToolContext) {
    const getState = tool(
      async () => JSON.stringify(context.getDocument()),
      {
        name: 'get_design_state',
        description: 'Read the current editable jersey design document before making changes. Use this to inspect existing colors and layers; never assume the design starts empty.',
        schema: z.object({}),
      },
    );

    const setColor = tool(
      async ({ colorControlId, color }) => {
        const next = this.state.setColorControl(context.getDocument(), colorControlId, color);
        context.setDocument(next);
        return JSON.stringify({ updated: true, colorControlId, color });
      },
      {
        name: 'set_region_color',
        description: 'Set one existing SVG color-control group such as COLOUR_BASE, COLOUR_SECONDARY, COLOUR_PRIMARY or COLOUR_HEM. These IDs are color controls, NOT physical garment regions.',
        schema: z.object({
          colorControlId: z.string().min(1).max(80),
          color: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
        }),
      },
    );

    const addOverlay = tool(
      async ({ id, regionId, fill, description, points }) => {
        const overlay = { id, regionId, fill, description, points };
        const next = this.state.upsertPanelOverlay(context.getDocument(), overlay);
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: id, regionId });
      },
      {
        name: 'add_panel_overlay',
        description: 'Add or replace an editable geometric color panel on FRONT_BODY or BACK_BODY. Points are normalized to that physical region bounding box (0..1). Use 3-12 points and a stable lowercase layer ID. This is for large non-repeating graphics such as diagonal chest bands, not all-over textures.',
        schema: z.object({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
          regionId: z.enum(['FRONT_BODY', 'BACK_BODY']),
          fill: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
          description: z.string().min(1).max(240),
          points: z.array(z.object({
            x: z.number().min(0).max(1),
            y: z.number().min(0).max(1),
          })).min(3).max(12),
        }),
      },
    );

    const addCollarLayers = tool(
      async ({ layers }) => {
        const next = this.state.upsertRegionLayers(context.getDocument(), {
          regionId: 'COLLAR',
          layers,
        });
        context.setDocument(next);
        return JSON.stringify({ updated: true, regionId: 'COLLAR', layerCount: layers.length });
      },
      {
        name: 'set_collar_layers',
        description: 'Set 2-3 independently editable nested color layers inside the COLLAR region. Use only when the brief asks for layered collar trim; scales must decrease inward.',
        schema: z.object({
          layers: z.array(z.object({
            id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
            fill: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
            scale: z.number().min(0.55).max(1),
          })).min(2).max(3),
        }),
      },
    );

    const removeLayer = tool(
      async ({ layerId }) => {
        const next = this.state.removePanelOverlay(context.getDocument(), layerId);
        context.setDocument(next);
        return JSON.stringify({ removed: true, layerId });
      },
      {
        name: 'remove_panel_overlay',
        description: 'Remove an existing panel overlay by its exact layer ID. Read get_design_state first and do not guess IDs.',
        schema: z.object({ layerId: z.string().min(1).max(40) }),
      },
    );

    return [getState, setColor, addOverlay, addCollarLayers, removeLayer];
  }
}
