import type { LogsmithOptions } from '@stacksjs/logsmith'

const config: LogsmithOptions = {
  // The changelog becomes the public release notes, which are no place for
  // anybody's email address.
  hideAuthorEmail: true,
}

export default config
