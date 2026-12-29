// What our four demo stores contain (see getstore-demo-stores.ts): one category and one theme each. Prices are in whole
// rupees, which is also how they are stored: the platform counts PKR without decimals, whatever the name priceCents says.
//
// Photos are from Burst by Shopify, https://burst.shopify.com/photos/<name>: free for commercial use, no attribution
// required, may not be sold as digital files. Look at a photo before using it: it must show the product, without a brand's logo.
import type { ProductInput } from '@shopnex/catalog'
import type { StoredThemeDocument } from '@shopnex/theme'

type Settings = StoredThemeDocument['settings']
type Section = StoredThemeDocument['pages'][string]['sections'][number]

export interface DemoStore {
  slug: string
  name: string
  tagline: string
  about: string
  themeId: string
  themeName: string
  settings: Settings
  home: Section[]
  collections: { title: string; slug: string; description: string; products: ProductInput[] }[]
}

export const DEMO_NOTICE = 'This is a demo store. Orders are not charged or shipped.'

/** "name", or "name:bottom" to keep that side when the photo is cropped square */
const square = (photo: string) => {
  const [name, crop = 'center'] = photo.split(':')
  return `https://burst.shopifycdn.com/photos/${name}.jpg?width=1200&height=1200&crop=${crop}`
}
const wide = (name: string) => `https://burst.shopifycdn.com/photos/${name}.jpg?width=2000`

const STOCK = 40

type Extra = Pick<ProductInput, 'options' | 'variants' | 'tags'> & { was?: number }

function product(
  title: string,
  price: number,
  type: string,
  photos: string[],
  description: string,
  { was, ...extra }: Extra = {},
): ProductInput {
  const prices = { priceCents: price, compareAtPriceCents: was ?? null }
  return {
    title,
    description,
    productType: type,
    images: photos.map((photo) => ({ url: square(photo), alt: title })),
    options: [],
    ...extra,
    variants: (extra.variants ?? [{ priceCents: 0 }]).map((v) => ({ ...v, ...prices, inventoryQuantity: STOCK })),
  }
}

const choices = (name: string, values: string[]): Extra => ({
  options: [{ name, values }],
  variants: values.map((value) => ({ options: { [name]: value }, priceCents: 0 })),
})
const sizes = (...values: string[]) => choices('Size', values)
/** Every color has its own photo */
const colors = (photos: Record<string, string>): Extra => ({
  options: [{ name: 'Color', values: Object.keys(photos) }],
  variants: Object.entries(photos).map(([color, photo]) => ({
    options: { Color: color },
    priceCents: 0,
    imageUrl: square(photo),
  })),
})

const section = (type: string, settings: Settings = {}, blocks?: [type: string, settings: Settings][]) => ({
  type,
  settings,
  ...(blocks && { blocks: blocks.map(([type, settings], i) => ({ id: `${type}-${i + 1}`, type, settings })) }),
})
const page = (...sections: Omit<Section, 'id'>[]): Section[] =>
  sections.map((s, i) => ({ id: `${s.type}-${i + 1}`, ...s }))

const sports: DemoStore = {
  slug: 'demo-sports',
  name: 'Maidan Sports',
  tagline: 'Football, fitness and cycling gear for every level.',
  about:
    'Maidan Sports sells gear for the pitch, the gym and the road: a short list of things we would train with ourselves.',
  themeId: 'ks-bootshop',
  themeName: 'KS BootShop',
  settings: { color_primary: '#e4572e', font_headings: 'Montserrat', font_body: 'Open Sans' },
  home: page(
    section('hero-carousel', { height: '80vh' }, [
      [
        'slide',
        {
          image: wide('cross-fit-rope-workout'),
          heading: 'Train like you mean it',
          text: 'Weights, mats and gear for the gym or your living room.',
          button_label: 'Shop fitness',
          button_link: '/collections/fitness',
        },
      ],
      [
        'slide',
        {
          image: wide('cyclist-on-bike-path'),
          heading: 'Take the long way home',
          text: 'Road and touring bikes, ready to ride.',
          button_label: 'Shop bikes and boards',
          button_link: '/collections/bikes-and-boards',
        },
      ],
      [
        'slide',
        {
          image: wide('shallow-depth-photo-of-soccer-net'),
          heading: 'Match day starts here',
          text: 'Footballs and boots for grass and turf.',
          button_label: 'Shop football',
          button_link: '/collections/football',
        },
      ],
    ]),
    section('featured-collections', { heading: 'Shop by sport' }, [
      ['collection', { collection: 'football' }],
      ['collection', { collection: 'fitness' }],
      ['collection', { collection: 'yoga' }],
      ['collection', { collection: 'bikes-and-boards' }],
    ]),
    section('featured-products', { heading: 'New in store', limit: 8, background: 'ks-bg-light' }),
    section('media-with-text', {
      image: wide('skateboarder-in-skate-park'),
      eyebrow: 'Bikes and boards',
      heading: 'Get outside',
      text: 'Pick up a complete skateboard or a road bike and find a new route this weekend.',
      button_label: 'See the range',
      button_link: '/collections/bikes-and-boards',
    }),
  ),
  collections: [
    {
      title: 'Football',
      slug: 'football',
      description: 'Balls and boots for grass and turf.',
      products: [
        product(
          'Match Football',
          4500,
          'Football',
          ['close-up-holding-soccer-ball', 'epic-player-holding-soccer-ball'],
          'Size 5 match ball with a textured cover for grip in wet and dry conditions.',
          { was: 5500 },
        ),
        product(
          'Leather Football Boots',
          12500,
          'Boots',
          ['soccer-cleats-and-ball'],
          'Soft leather boots with molded studs for firm natural grass.',
          sizes('40', '41', '42', '43', '44'),
        ),
      ],
    },
    {
      title: 'Fitness',
      slug: 'fitness',
      description: 'Strength and training gear for the gym or home.',
      products: [
        product(
          'Rubber Hex Dumbbell',
          3800,
          'Weights',
          ['lighting-a-weight'],
          'Rubber-coated dumbbell with a contoured steel handle. Sold singly.',
          choices('Weight', ['5 kg', '7.5 kg', '10 kg']),
        ),
        product(
          'Insulated Steel Bottle',
          2400,
          'Bottle',
          ['yoga-mat-flatlay-with-laptop-and-water-bottle'],
          'Double-walled 500 ml bottle that keeps water cold through a long session.',
        ),
        product(
          'Activity Band',
          6500,
          'Wearable',
          ['fitness-tracker', 'runner-wearing-fitness-tracker-watch'],
          'Slim band that counts steps, tracks sleep and shows the time.',
          { was: 7900 },
        ),
        product(
          'Climbing Carabiner Set',
          5200,
          'Climbing',
          ['climbers-backpack-caribiners'],
          'Five lightweight carabiners for clipping gear to a harness or a pack.',
        ),
      ],
    },
    {
      title: 'Yoga',
      slug: 'yoga',
      description: 'Mats, wheels and leggings for daily practice.',
      products: [
        product(
          'Everyday Yoga Mat',
          3200,
          'Mat',
          [
            'walking-with-rolled-up-yoga-matt',
            'person-holds-a-rolled-up-yoga-mat-under-arm',
            'hands-hold-up-a-pink-yoga-mat-outdoors',
          ],
          'A 6 mm mat with a grippy surface on both sides.',
          colors({
            Mint: 'walking-with-rolled-up-yoga-matt',
            Purple: 'person-holds-a-rolled-up-yoga-mat-under-arm',
            Pink: 'hands-hold-up-a-pink-yoga-mat-outdoors',
          }),
        ),
        product(
          'Yoga Wheel',
          4200,
          'Yoga prop',
          ['spinal-twist-yoga-wheel', 'yoga-backbend-wheel'],
          'Supports your back in deep stretches and helps open the shoulders.',
        ),
        product(
          'High-Waist Training Leggings',
          3900,
          'Leggings',
          ['female-yoga-fashion-with-yoga-mat'],
          'Stretch leggings with a wide waistband that stays in place.',
          sizes('S', 'M', 'L', 'XL'),
        ),
      ],
    },
    {
      title: 'Bikes and Boards',
      slug: 'bikes-and-boards',
      description: 'Two wheels or four.',
      products: [
        product(
          'City Road Bike',
          68000,
          'Bicycle',
          ['new-road-bike', 'road-bike'],
          'Steel road bike with drop handlebars and slim tires for quick city rides.',
          choices('Frame', ['52 cm', '54 cm', '56 cm']),
        ),
        product(
          'Touring Bike with Rack',
          82000,
          'Bicycle',
          ['green-bike-by-water:bottom'],
          'Bright aluminium frame, disc brakes and a rear rack for longer trips.',
          { was: 89000 },
        ),
        product(
          'Complete Skateboard',
          9500,
          'Skateboard',
          ['black-skateboard-on-paved-surface', 'look-down-at-beaten-skateboard'],
          'Maple deck, assembled and ready to ride.',
        ),
      ],
    },
  ],
}

const fashion: DemoStore = {
  slug: 'demo-fashion',
  name: 'Gulmohar Studio',
  tagline: 'Everyday clothing, bags and accessories.',
  about:
    'Gulmohar Studio makes a small wardrobe that works together: easy basics, a few statement pieces and accessories to finish.',
  themeId: 'shopco',
  themeName: 'Shopco',
  settings: {
    accent_color: '#9c4a2f',
    background_color: '#fbf8f3',
    text_color: '#2a211c',
    surface_color: '#f1e9de',
    sale_color: '#c2410c',
    heading_font: 'Anton',
    body_font: 'Manrope',
  },
  home: page(
    section('hero', {
      heading: 'Dress for the day you want',
      text: 'Easy basics, a few statement pieces, and the bags and shoes to go with them.',
      button_label: 'Shop clothing',
      button_link: '/collections/clothing',
      image: wide('model-wearing-leather-jacket-and-tan-pants'),
    }),
    section('product-row', { heading: 'New arrivals' }),
    section('product-row', { heading: 'Bags', collection: 'bags', divider: true }),
    section('style-grid', { heading: 'Browse the studio' }, [
      ['collection', { collection: 'clothing' }],
      ['collection', { collection: 'bags' }],
      ['collection', { collection: 'shoes' }],
      ['collection', { collection: 'accessories' }],
    ]),
  ),
  collections: [
    {
      title: 'Clothing',
      slug: 'clothing',
      description: 'Basics and statement pieces.',
      products: [
        product(
          'Everyday Crew Tee',
          1800,
          'T-shirt',
          ['blue-t-shirt', 'red-t-shirt', 'green-t-shirt'],
          'Midweight cotton tee with a regular fit.',
          colors({ Blue: 'blue-t-shirt', Red: 'red-t-shirt', Green: 'green-t-shirt' }),
        ),
        product(
          'Grey Marl Hoodie',
          4800,
          'Hoodie',
          ['close-up-grey-marl-hoodie'],
          'Heavy brushed fleece with a roomy hood.',
          sizes('S', 'M', 'L', 'XL'),
        ),
        product(
          'Black Bomber Jacket',
          8900,
          'Jacket',
          ['urban-mens-fashion'],
          'Light padded bomber with ribbed cuffs and a zip front.',
          { ...sizes('S', 'M', 'L', 'XL'), was: 10900 },
        ),
        product(
          'Leather Blazer',
          24500,
          'Jacket',
          ['close-up-leather-jacket-over-shoulders', 'model-with-leather-jacket-over-shoulders'],
          'Soft black leather, cut long and relaxed.',
          sizes('S', 'M', 'L'),
        ),
        product(
          'Straight Denim Jeans',
          5200,
          'Jeans',
          ['a-pile-of-denim-jeans-in-different-shades-of-blue'],
          'Sturdy denim with a straight leg, in a mid blue wash.',
          sizes('30', '32', '34', '36'),
        ),
        product(
          'Emerald Maxi Dress',
          9800,
          'Dress',
          ['flowing-summer-green-dress:right'],
          'A floor-length dress in light, flowing fabric.',
          sizes('S', 'M', 'L'),
        ),
        product(
          'Paisley Lace-Trim Dress',
          7600,
          'Dress',
          ['womens-boho-dress'],
          'Printed dress with a gathered waist and lace at the hem and cuffs.',
          { ...sizes('S', 'M', 'L'), was: 8900 },
        ),
      ],
    },
    {
      title: 'Bags',
      slug: 'bags',
      description: 'For the office, the evening and everything between.',
      products: [
        product(
          'Red Chain Shoulder Bag',
          6900,
          'Bag',
          ['bright-red-purse-with-gold', 'red-purse-with-gold-chain'],
          'Structured bag with a gold clasp and chain strap.',
        ),
        product(
          'Tan Saddle Bag',
          7800,
          'Bag',
          ['brown-purse-with-shoulder-strap'],
          'A curved flap bag with an adjustable shoulder strap.',
        ),
        product(
          'Sky Blue Tote',
          7200,
          'Bag',
          ['modern-blue-handbag'],
          'A roomy everyday tote with slim handles and a zip charm.',
        ),
        product(
          'Black City Backpack',
          8400,
          'Backpack',
          ['casual-black-backpack', 'black-fashion-backpack'],
          'Slim backpack with a front zip pocket.',
        ),
      ],
    },
    {
      title: 'Shoes',
      slug: 'shoes',
      description: 'Easy pairs for every day.',
      products: [
        product(
          'Classic Penny Loafers',
          8900,
          'Shoes',
          ['loafers-leaning-along-white-wall'],
          'Slip-on loafers with a low stacked heel.',
          sizes('37', '38', '39', '40', '41'),
        ),
        product(
          'Navy Canvas Shoes',
          4600,
          'Shoes',
          ['pair-of-navy-blue-skate-shoes:bottom'],
          'Canvas lace-ups with contrast laces and a white sole.',
          sizes('40', '41', '42', '43', '44'),
        ),
      ],
    },
    {
      title: 'Accessories',
      slug: 'accessories',
      description: 'The finishing touches.',
      products: [
        product(
          'Leather Strap Watch',
          11500,
          'Watch',
          ['watch-with-leather-strap-near-leaves'],
          'A clean white dial in a rose gold case, on a brown leather strap.',
        ),
        product(
          'Tortoise Sunglasses',
          3400,
          'Sunglasses',
          ['summer-sunglasses'],
          'Classic tortoise frame with warm tinted lenses.',
        ),
        product(
          'Layered Gold Necklace',
          2900,
          'Necklace',
          ['dainty-gold-necklace'],
          'Three fine gold-tone chains on one clasp.',
        ),
      ],
    },
  ],
}

const tech: DemoStore = {
  slug: 'demo-tech',
  name: 'Bijli Tech',
  tagline: 'Audio, cameras, drones and everyday devices.',
  about: 'Bijli Tech picks a few good devices in each category, so choosing one takes minutes and not a weekend.',
  themeId: 'storeplate',
  themeName: 'Storeplate',
  settings: {
    color_primary: '#1f4e79',
    color_body: '#ffffff',
    color_border: '#dbe6f0',
    color_light: '#eef4f9',
    color_dark: '#0f2a42',
    color_text: '#3d4b59',
    color_text_dark: '#0f2a42',
    color_text_light: '#6b7c8c',
    font: 'DM Sans',
  },
  home: page(
    section('hero_slider', { collection: 'audio', count: 3 }),
    section('collections', { heading: 'Shop by category' }),
    section('featured_products', { heading: 'New in store', subheading: 'The latest devices on our shelves' }),
    section('call_to_action', {
      subheading: 'Cameras and drones',
      heading: 'See it from above',
      text: 'Folding drones, cameras and the gear that keeps your shots steady.',
      image: square('drone-flying-overhead'),
      button_label: 'Shop cameras and drones',
      button_link: '/collections/cameras-and-drones',
    }),
  ),
  collections: [
    {
      title: 'Audio',
      slug: 'audio',
      description: 'Headphones, earbuds and turntables.',
      products: [
        product(
          'Wireless Over-Ear Headphones',
          14500,
          'Headphones',
          ['wireless-headphones', 'black-headphones-closeup', 'over-ear-headphones'],
          'Folding headphones with soft ear cushions. Use them wireless or with the cable.',
          { was: 17500 },
        ),
        product(
          'True Wireless Earbuds',
          8900,
          'Earbuds',
          ['black-wireless-bluetooth-earbuds-on-white-background'],
          'Compact earbuds with a snug fit and touch controls.',
        ),
        product(
          'Sport Ear-Hook Earphones',
          3200,
          'Earphones',
          ['sport-headphones', 'red-bluetooth-earbuds'],
          'Bright earphones with flexible hooks that stay put on a run.',
        ),
        product(
          'Direct-Drive Turntable',
          48000,
          'Turntable',
          ['turntable-sat-in-a-store-window'],
          'A solid deck with a steady platter for records at 33 and 45 rpm.',
        ),
      ],
    },
    {
      title: 'Cameras and Drones',
      slug: 'cameras-and-drones',
      description: 'Shoot from the ground or the air.',
      products: [
        product(
          'Folding Camera Drone Kit',
          165000,
          'Drone',
          ['drone-knoll-flatlay', 'drone-flying-overhead'],
          'A folding drone with its controller, spare propellers, batteries and a carry case.',
          { was: 182000 },
        ),
        product(
          'DSLR Camera with 50 mm Lens',
          142000,
          'Camera',
          ['camera-closeup'],
          'A dependable camera body with a bright 50 mm lens for portraits and low light.',
        ),
        product(
          'Phone Gimbal Stabilizer',
          21500,
          'Gimbal',
          ['mobile-phone-and-gimbal-in-hand'],
          'Three-axis stabilizer that folds small and keeps phone video smooth.',
        ),
        product(
          'Studio Tripod',
          12800,
          'Tripod',
          ['in-home-camera-set-up'],
          'Extends to 165 cm with a fluid head and quick-release plate.',
        ),
      ],
    },
    {
      title: 'Computers and Tablets',
      slug: 'computers-and-tablets',
      description: 'For work, study and play.',
      products: [
        product(
          '14-inch Laptop',
          215000,
          'Laptop',
          ['laptop-computer-on-wooden-table'],
          'A slim aluminium laptop with all-day battery life.',
          choices('Storage', ['256 GB', '512 GB']),
        ),
        product(
          '10-inch Tablet with Stylus',
          78000,
          'Tablet',
          ['tablet-on-wooden-desk'],
          'A sharp 10-inch screen for notes, drawing and films. The stylus is in the box.',
        ),
        product(
          'Wireless Mouse',
          2600,
          'Mouse',
          ['red-mouse-computer'],
          'A comfortable red mouse with a small USB receiver.',
        ),
        product(
          'Gaming Mouse and Glasses Set',
          6400,
          'Mouse',
          ['gaming-glasses-mouse'],
          'A fast wireless mouse, with tinted glasses for long evenings at the screen.',
        ),
      ],
    },
    {
      title: 'Phones and Wearables',
      slug: 'phones-and-wearables',
      description: 'Small devices for your pocket and wrist.',
      products: [
        product(
          '6.5-inch Smartphone',
          64000,
          'Smartphone',
          ['flatlay-of-a-tablet-cellphone-and-laptop-keyboard-on-grey'],
          'A large edge-to-edge display and two-day battery.',
          choices('Storage', ['128 GB', '256 GB']),
        ),
        product(
          'Smart Watch',
          32000,
          'Watch',
          ['arms-reach-up-with-a-smart-watch-on'],
          'Notifications, heart rate and workouts on a woven strap.',
        ),
        product(
          'Printed Phone Case',
          1200,
          'Phone case',
          ['colorful-cellphone-cases', 'smart-phone-cases-stack'],
          'A slim printed case with raised edges around the screen.',
        ),
      ],
    },
  ],
}

const home: DemoStore = {
  slug: 'demo-home',
  name: 'Aangan Home',
  tagline: 'Calm, useful things for every room.',
  about: 'Aangan Home collects simple pieces for the bedroom, the kitchen and the corners in between.',
  themeId: 'maison',
  themeName: 'Maison',
  settings: {
    accent_color: '#2e6b57',
    paper_color: '#eef1ec',
    ink_color: '#1e2a25',
    heading_font: 'DM Serif Display',
    body_font: 'Karla',
    footer_text: DEMO_NOTICE,
  },
  home: page(
    section('house-hero', {
      eyebrow: 'Demo store',
      heading: 'A home that feels like yours',
      text: 'Soft textiles, warm light and things you will use every day.',
    }),
    section('banner', {
      image: wide('photo-of-a-desk-and-white-corner-seating-area'),
      eyebrow: 'Bedroom',
      heading: 'Slow mornings',
      text: 'Cotton bedding, cushions and a lamp to read by.',
      button_label: 'Shop bedroom',
      button_link: '/collections/bedroom',
      height: 'large',
    }),
    section('featured-collection', { heading: 'Light and scent', collection: 'candles-and-light' }),
    section('archive', { count: 12 }),
  ),
  collections: [
    {
      title: 'Bedroom',
      slug: 'bedroom',
      description: 'Bedding, cushions and furniture.',
      products: [
        product(
          'White Cotton Bed Set',
          8900,
          'Bedding',
          ['close-up-of-a-white-sheets-and-pillow-on-a-cozy-bed', 'white-pillows-and-sheets-of-a-bed-unmade'],
          'A fitted sheet, duvet cover and two pillowcases in washed cotton.',
          choices('Size', ['Single', 'Double', 'King']),
        ),
        product(
          'Teak Headboard Bed',
          74000,
          'Furniture',
          ['teak-headboard-table', 'bedroom-side-table-light'],
          'A low bed with a solid teak headboard. Mattress not included.',
          choices('Size', ['Double', 'King']),
        ),
        product(
          'Mustard Textured Cushion',
          2400,
          'Cushion',
          ['yellow-pillow-bedside-table'],
          'A woven cushion with a fringe detail. The insert is included.',
        ),
        product(
          'Striped Cotton Pillow',
          1900,
          'Cushion',
          ['bed-bedside-table'],
          'Bold charcoal and white stripes on heavy cotton.',
          { was: 2300 },
        ),
        product(
          'Faux Fur Cushion',
          2800,
          'Cushion',
          ['livingroom-rainbows'],
          'A soft teal cushion for the sofa or a reading chair.',
        ),
      ],
    },
    {
      title: 'Candles and Light',
      slug: 'candles-and-light',
      description: 'Warm light for the evening.',
      products: [
        product(
          'Soy Jar Candle',
          1600,
          'Candle',
          ['diy-organic-candle:bottom'],
          'Hand-poured soy wax with a wooden wick, in a jar with a lid.',
        ),
        product(
          'Sage Pillar Candles',
          2200,
          'Candle',
          ['autumn-home-decor'],
          'A pair of pillar candles wrapped in twine and sage leaves.',
        ),
        product(
          'Copper Bedside Lamp',
          6800,
          'Lamp',
          ['copper-light-in-bedroom:right'],
          'A slim copper lamp with an exposed bulb.',
          { was: 7900 },
        ),
        product(
          'Geometric Candle Holder',
          1500,
          'Candle holder',
          ['plants-and-table-decorations'],
          'An open copper-tone frame for a tea light or a small plant.',
        ),
      ],
    },
    {
      title: 'Kitchen and Bath',
      slug: 'kitchen-and-bath',
      description: 'Everyday things, made well.',
      products: [
        product(
          'Stoneware Coffee Cup',
          1400,
          'Tableware',
          ['coffee-from-above'],
          'A rounded glazed cup without a handle, for coffee or tea.',
        ),
        product(
          "Chef's Knife",
          5400,
          'Kitchen tool',
          ['kitchen-ready-for-cooking'],
          'A 20 cm steel blade with a balanced wooden handle.',
        ),
        product(
          'Cotton Towel Set',
          4200,
          'Towels',
          ['folded-dusty-blue-and-pink-towels'],
          'Three thick cotton towels in soft blue and white.',
        ),
      ],
    },
    {
      title: 'Plants',
      slug: 'plants',
      description: 'Easy greenery for indoors.',
      products: [
        product(
          'Snake Plant in White Pot',
          3600,
          'Plant',
          ['house-plant-in-white-pot:right'],
          'Needs little light and water. Comes in a white ceramic pot.',
        ),
        product(
          'Trailing Vine with Round Shelf',
          5900,
          'Plant',
          ['gold-shelf-with-a-green-vine-house-plant'],
          'A trailing plant on a round gold-tone wall shelf.',
        ),
      ],
    },
  ],
}

export const DEMO_STORES = [sports, fashion, tech, home]
