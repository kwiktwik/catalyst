/** One WhatsApp account as Meta's Graph API returns it. No real account. */

export const phoneNumberId = '106540352242922'
export const accountId = '102290129340398'
export const orderShipped = {
  name: 'order_shipped',
  language: 'en_US',
  status: 'APPROVED',
  category: 'UTILITY',
  parameter_format: 'POSITIONAL',
  components: [
    {
      type: 'BODY',
      text: 'Hi {{1}}, your order {{2}} has shipped.',
      example: { body_text: [['Asha', '981']] },
    },
  ],
}

export const saleNamed = {
  name: 'big_sale',
  language: 'en',
  status: 'APPROVED',
  category: 'MARKETING',
  parameter_format: 'NAMED',
  components: [
    {
      type: 'HEADER',
      format: 'IMAGE',
      example: { header_handle: ['https://scontent.example/x'] },
    },
    {
      type: 'BODY',
      text: 'Hi {{first_name}}, use {{code}} today.',
      example: {
        body_text_named_params: [
          { param_name: 'first_name', example: 'Asha' },
          { param_name: 'code', example: 'DIWALI' },
        ],
      },
    },
    { type: 'FOOTER', text: 'Reply STOP to opt out' },
    {
      type: 'BUTTONS',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Stop promotions' },
        {
          type: 'URL',
          text: 'Shop now',
          url: 'https://shop.example/s/{{1}}',
          example: ['summer'],
        },
        { type: 'COPY_CODE', text: 'Copy offer code', example: ['DIWALI'] },
      ],
    },
  ],
}

export const paused = { ...orderShipped, name: 'old_news', status: 'PAUSED' }

export const carousel = {
  name: 'cards',
  language: 'en',
  status: 'APPROVED',
  category: 'MARKETING',
  components: [
    { type: 'BODY', text: 'Look' },
    { type: 'CAROUSEL', cards: [] },
  ],
}
