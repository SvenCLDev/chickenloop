#!/bin/bash

# Guide for a collaborator to set up their own Vercel project.
# Does not embed database credentials.

echo "Friend Vercel Setup Guide"
echo "============================"
echo ""
echo "Vercel Hobby Plan may not allow team members on one project."
echo "A collaborator can deploy their own Vercel project linked to the same GitHub repo."
echo ""
echo "Steps:"
echo ""
echo "1. Sign up / log in at https://vercel.com"
echo "2. Import the GitHub repository for this project"
echo "3. Configure environment variables in the Vercel dashboard:"
echo "   - MONGODB_URI: obtain from the project owner via a password manager"
echo "     (Production uses chickenloop-db.iskyisd.mongodb.net / database chickenloop)"
echo "   - JWT_SECRET: obtain from the project owner via a password manager"
echo "   - Other required vars from .env.example"
echo "4. Deploy"
echo ""
echo "Never commit connection strings or passwords to Git."
echo ""
