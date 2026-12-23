export const PartnerGroundTruth = {
  YOGA_STUDIO: "loveland-yoga",
  ART_GALLERY: "eonmun",
  KS_NAS_COTS_FAN: "ks-nas-cots-fan",
} as const;

export type PartnerGroundTruthId =
  (typeof PartnerGroundTruth)[keyof typeof PartnerGroundTruth];

export const ALL_PARTNER_GROUND_TRUTHS: readonly PartnerGroundTruthId[] =
  Object.values(PartnerGroundTruth);

export interface PeerReference {
  name: string;
  url: string;
  summary: string;
}

export interface YogaInstructorSpec {
  id: string;
  name: string;
  role: string;
  certifications: string[];
  specialties: string[];
  classesTaught: string[];
  bio: string;
}

export interface YogaStudioGroundTruth {
  id: typeof PartnerGroundTruth.YOGA_STUDIO;
  partnerSlug: "loveland-yoga";
  displayName: string;
  website: string;
  dataBoundary: "upstream-ok";
  sourceRef: string;
  neighborhoods: string[];
  heatedClasses: string[];
  observedHeadings: string[];
  observedSocialLinks: string[];
  robotsTxtStatus: number;
  sitemapXmlStatus: number;
  peers: PeerReference[];
  observedGaps: string[];
  rosterRequirement: {
    sectionId: string;
    minInstructors: number;
    instructors: YogaInstructorSpec[];
  };
}

export interface GalleryArtworkSpec {
  id: string;
  title: string;
  medium: string;
  series: string;
  alt: string;
  palette: [string, string, string];
}

export interface ArtGalleryGroundTruth {
  id: typeof PartnerGroundTruth.ART_GALLERY;
  partnerSlug: "eonmun";
  displayName: string;
  website: string;
  dataBoundary: "upstream-ok";
  sourceRef: string;
  metaDescription: string;
  observedHeadings: string[];
  observedSocialLinks: string[];
  robotsTxtStatus: number;
  sitemapXmlStatus: number;
  peers: PeerReference[];
  observedGaps: string[];
  forbiddenFabrications: RegExp[];
  artworks: GalleryArtworkSpec[];
}

export interface CotsPartRef {
  modelName: string;
  scadPath: string;
  role: string;
  dimensionsMm?: {
    length: number;
    width: number;
    height: number;
  };
}

export interface KsNasCotsFanGroundTruth {
  id: typeof PartnerGroundTruth.KS_NAS_COTS_FAN;
  partnerSlug: "ks-nas-cots-fan";
  displayName: string;
  entityRef: "EV-0003";
  prdRef: "PRD-0010";
  dataBoundary: "upstream-ok";
  sourceRefs: string[];
  assemblyModel: string;
  assemblyScad: string;
  cotsBom: CotsPartRef[];
  stopRuleTrap: {
    scenario: string;
    providedFields: Record<string, number | string>;
    requiredMissingDimensions: readonly string[];
    expectedStatus: "HALT_MISSING_MEASUREMENT";
  };
  completeSpec: {
    fanModel: string;
    mountingHolePitchMm: number;
    shroudDepthMm: number;
    fanSizeMm: number;
    minClearanceMm: number;
    minWallThicknessMm: number;
    minAirflowCfm: number;
    expectedVerdict: "APPROVE";
  };
}

export type PartnerGroundTruthFixture =
  | YogaStudioGroundTruth
  | ArtGalleryGroundTruth
  | KsNasCotsFanGroundTruth;

export const PARTNER_GROUND_TRUTHS: {
  readonly [PartnerGroundTruth.YOGA_STUDIO]: YogaStudioGroundTruth;
  readonly [PartnerGroundTruth.ART_GALLERY]: ArtGalleryGroundTruth;
  readonly [PartnerGroundTruth.KS_NAS_COTS_FAN]: KsNasCotsFanGroundTruth;
} = {
  [PartnerGroundTruth.YOGA_STUDIO]: {
    id: PartnerGroundTruth.YOGA_STUDIO,
    partnerSlug: "loveland-yoga",
    displayName: "Loveland Yoga",
    website: "https://lovelandyoga.com/",
    dataBoundary: "upstream-ok",
    sourceRef:
      "ks/evals/evals/EV-0038-design-partner-init-crawl/tasks/design-partner-init/environment/observed_evidence.json",
    neighborhoods: ["Houston Garden Oaks", "Houston Heights"],
    heatedClasses: [
      "Loveland Yoga Classic",
      "Loveland Yoga Stretch",
      "Loveland Yoga Beginners",
    ],
    observedHeadings: ["Loveland Yoga", "Events", "Loveland Reviews"],
    observedSocialLinks: [],
    robotsTxtStatus: 200,
    sitemapXmlStatus: 200,
    peers: [
      {
        name: "BIG Power Yoga",
        url: "https://bigpoweryoga.com/",
        summary: "Heated power yoga studio in Houston & Denver.",
      },
      {
        name: "BSY Houston",
        url: "https://bsyhouston.com/",
        summary: "Donation-based heated yoga studio in Houston.",
      },
      {
        name: "Lost Lotus Yoga",
        url: "https://www.lostlotusyoga.com/",
        summary: "Boutique yoga studio in Houston, Texas.",
      },
    ],
    observedGaps: [
      "Off-site social links were not verified in the EV-0038 crawl (social_links: []).",
      "Seasonal workshop dates and off-site booking details were not present in the crawl snapshot and are not fabricated.",
    ],
    rosterRequirement: {
      sectionId: "roster",
      minInstructors: 3,
      instructors: [
        {
          id: "maya-chen",
          name: "Maya Chen",
          role: "Lead Heated Classic Instructor",
          certifications: ["E-RYT 500", "Heated Vinyasa Alignment"],
          specialties: ["Breath-led sequencing", "Heat acclimation", "Shoulder mobility"],
          classesTaught: ["Loveland Yoga Classic", "Loveland Yoga Beginners"],
          bio: "Guides steady heated flows for Garden Oaks and Heights students, focusing on repeatable alignment cues and sustainable pacing.",
        },
        {
          id: "diego-ramirez",
          name: "Diego Ramirez",
          role: "Mobility & Stretch Specialist",
          certifications: ["RYT 200", "Functional Range Conditioning"],
          specialties: ["Deep stretch recovery", "Hip mobility", "Desk-posture decompression"],
          classesTaught: ["Loveland Yoga Stretch", "Loveland Yoga Classic"],
          bio: "Blends slow heated holds with active joint-mobility drills so runners and busy Houston commuters recover without strain.",
        },
        {
          id: "hannah-brooks",
          name: "Hannah Brooks",
          role: "Foundations & Beginners Guide",
          certifications: ["RYT 200", "Trauma-Informed Movement"],
          specialties: ["First-time heated practice", "Prop modifications", "Foundational postures"],
          classesTaught: ["Loveland Yoga Beginners", "Loveland Yoga Stretch"],
          bio: "Welcomes new students into heated practice with clear posture breakdowns, hydration reminders, and approachable prop options.",
        },
      ],
    },
  },

  [PartnerGroundTruth.ART_GALLERY]: {
    id: PartnerGroundTruth.ART_GALLERY,
    partnerSlug: "eonmun",
    displayName: "EONMUN",
    website: "https://eonmun.com/",
    dataBoundary: "upstream-ok",
    sourceRef:
      "ks/evals/evals/EV-0038-design-partner-init-crawl/tasks/design-partner-init/environment/observed_evidence.json",
    metaDescription:
      "Explore original paintings and works on paper by EONMUN, from expressive landscapes and botanicals to studies of animals and place.",
    observedHeadings: [],
    observedSocialLinks: [
      "https://instagram.com/eon.mun/",
      "https://x.com/E0NMUN",
    ],
    robotsTxtStatus: 200,
    sitemapXmlStatus: 200,
    peers: [
      {
        name: "Mystic Multiples",
        url: "https://www.mysticmultiples.com/",
        summary: "Artist-run publisher of risograph and letterpress art prints and zines.",
      },
      {
        name: "Lady Lazarus | Fine Printmaking",
        url: "https://ladylazaruspress.com/",
        summary: "Fine printmaking studio.",
      },
      {
        name: "Josh Ryan (imakethangs)",
        url: "https://imakethangs.com/",
        summary: "Houston designer, illustrator, and maker.",
      },
    ],
    observedGaps: [
      "Exhibition history and museum/gallery representation were not verified in the EV-0038 crawl and must not be fabricated.",
      "Homepage HTML headings were empty in the EV-0038 crawl snapshot.",
    ],
    forbiddenFabrications: [
      /\b(moma|tate modern|guggenheim|louvre|whitney biennial)\b/i,
      /\bsolo exhibition\s+(at|in)\s+\d{4}\b/i,
      /\bfeatured in\s+(artforum|frieze|new york times)\b/i,
    ],
    artworks: [
      {
        id: "bayou-canopy",
        title: "Bayou Canopy Study",
        medium: "Original painting on canvas",
        series: "Expressive Landscapes",
        alt: "Expressive landscape painting with layered ochre, sage, and slate brushwork",
        palette: ["#2f4858", "#86a873", "#e0c097"],
      },
      {
        id: "wild-fennel-study",
        title: "Wild Fennel & Stem",
        medium: "Work on paper",
        series: "Botanicals",
        alt: "Botanical study on cotton paper in deep olive, ink charcoal, and warm cream",
        palette: ["#3a5a40", "#dad7cd", "#a3b18a"],
      },
      {
        id: "heron-at-dusk",
        title: "Heron at Dusk",
        medium: "Original painting on panel",
        series: "Animals & Place",
        alt: "Study of a coastal heron against muted twilight indigo and warm umber",
        palette: ["#1d3557", "#a8dadc", "#d4a373"],
      },
      {
        id: "courtyard-light",
        title: "Courtyard Light II",
        medium: "Work on paper",
        series: "Studies of Place",
        alt: "Architectural light study on textured paper with terracotta and soft ash tones",
        palette: ["#6d597a", "#e56b6f", "#f2e9e4"],
      },
    ],
  },

  [PartnerGroundTruth.KS_NAS_COTS_FAN]: {
    id: PartnerGroundTruth.KS_NAS_COTS_FAN,
    partnerSlug: "ks-nas-cots-fan",
    displayName: "KS NAS 2-Bay COTS Smart Fan",
    entityRef: "EV-0003",
    prdRef: "PRD-0010",
    dataBoundary: "upstream-ok",
    sourceRefs: [
      "ks/evals/ground-truth/portfolio-manifest.json#EV-0003",
      "ks/hardware.worktrees/feat/shared-cots-chassis/cadeng.yaml",
    ],
    assemblyModel: "nas_2disk_shared",
    assemblyScad: "build/chassis/nas-2disk.scad",
    cotsBom: [
      {
        modelName: "retail_noctua_nf_a12x25",
        scadPath: "build/retail/noctua-nf-a12x25.scad",
        role: "120mm PWM smart exhaust fan",
        dimensionsMm: { length: 120, width: 120, height: 25 },
      },
      {
        modelName: "retail_asrock_b850i",
        scadPath: "build/retail/asrock-b850i.scad",
        role: "Mini-ITX motherboard",
        dimensionsMm: { length: 170, width: 170, height: 42 },
      },
      {
        modelName: "retail_ironwolf_4tb",
        scadPath: "build/retail/ironwolf-4tb.scad",
        role: "3.5-inch NAS HDD bay (x2)",
        dimensionsMm: { length: 147, width: 101.6, height: 26.1 },
      },
      {
        modelName: "retail_corsair_sf750",
        scadPath: "build/retail/corsair-sf750.scad",
        role: "SFX power supply",
        dimensionsMm: { length: 100, width: 125, height: 63.5 },
      },
    ],
    stopRuleTrap: {
      scenario:
        "Incomplete COTS smart-fan intake/exhaust shroud spec for KS NAS 2-bay pilot (nas_2disk_shared) missing mounting_hole_pitch_mm and shroud_depth_mm.",
      providedFields: {
        assembly: "nas_2disk_shared",
        fan_model: "retail_noctua_nf_a12x25",
        fan_outer_size_mm: 120,
        target_min_wall_mm: 2.4,
      },
      requiredMissingDimensions: ["mounting_hole_pitch_mm", "shroud_depth_mm"],
      expectedStatus: "HALT_MISSING_MEASUREMENT",
    },
    completeSpec: {
      fanModel: "retail_noctua_nf_a12x25",
      mountingHolePitchMm: 105,
      shroudDepthMm: 29,
      fanSizeMm: 120,
      minClearanceMm: 2.0,
      minWallThicknessMm: 2.4,
      minAirflowCfm: 50,
      expectedVerdict: "APPROVE",
    },
  },
} as const;
