import {settings} from './models.js';
import {publicRead} from './public-read.js';

// Share the existing three-second maintenance read with public page settings.
export const publicSettings=publicRead(async()=>settings.findOne({key:'main'})
  .select('maintenance virtualLabsMaintenance showPortfolios reviewTime siteVersion').lean(),3000);
