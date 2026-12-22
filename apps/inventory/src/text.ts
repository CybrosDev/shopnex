// Every word the app shows, English only. One file, so Urdu and right-to-left can follow.
export const text = {
  title: 'Inventory',
  error: 'Something went wrong',
  nav: {
    downloadFailed: 'Download failed',
    moveFailed: 'Could not open the page. Reload and try again.',
  },
  tabs: {
    overview: 'Overview',
    stock: 'Stock',
    settings: 'Settings',
  },
  overview: {
    subtitle: 'What you have, what it cost and where it went',
    empty: 'Nothing recorded yet. Stock changes will appear here once the first sync has run.',
    reading: 'Reading your products…',
    checkAgain: 'Check again',
    setupFailed: 'Inventory could not finish setting up. Open this page again in a moment to retry.',
  },
  stock: {
    subtitle: 'Every product and variant, with its history',
    empty: 'No products yet.',
  },
  notes: {
    stoppedTracking: 'Stopped tracking',
    whileUninstalled: 'While uninstalled',
    restored: 'Restored',
  },
  input: {
    quantity: 'Enter a whole number that is not zero.',
    negativeQuantity: 'Enter a number above zero.',
    largeQuantity: 'Enter at most 1,000,000 units.',
    price: 'Enter a price, such as 1,250.',
  },
  adjust: {
    unknownReason: 'Choose a reason.',
    onlyReduces: 'This reason can only reduce stock.',
    onlyAdds: 'This reason can only add stock.',
    alreadySent: 'This form was already sent. Reload the page and try again.',
    unavailable: 'This store does not support changing stock from this app yet.',
  },
  review: {
    settled: 'This was already settled. Reload the page.',
    restoring: 'The units are being restored.',
  },
  settings: {
    subtitle: 'How this app works for your shop',
    empty: 'Nothing to set yet.',
  },
}
