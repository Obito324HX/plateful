const { z } = require('zod');

const fullName = z.string({ message: 'Full name is required' }).trim()
  .min(2, 'Full name is too short').max(100, 'Full name is too long');

const email = z.string({ message: 'Email is required' }).trim().toLowerCase()
  .max(200, 'Email is too long').email('Enter a valid email address');

const password = z.string({ message: 'Password is required' })
  .min(8, 'Password must be at least 8 characters')
  .max(100, 'Password is too long')
  .regex(/[A-Za-z]/, 'Password must contain a letter')
  .regex(/[0-9]/, 'Password must contain a number');

const phone = z.string().trim()
  .regex(/^\+?[0-9 ]{9,15}$/, 'Enter a valid phone number').optional().or(z.literal(''));

module.exports = { fullName, email, password, phone };
