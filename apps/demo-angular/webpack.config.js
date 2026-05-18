const webpack = require('@nativescript/webpack');
const { resolve } = require('path');

module.exports = (env) => {
  webpack.init(env);
  webpack.useConfig('angular');

  webpack.chainWebpack((config) => {
    // shared demo code
    config.resolve.alias.set('@demo/shared', resolve(__dirname, '..', '..', 'tools', 'demo'));
    // resolve plugin packages from dist so webpack can find their platform JS
    // config.resolve.alias.set('@nativescript/sqlite-metal', resolve(__dirname, '..', '..', 'dist', 'packages', 'sqlite-metal'));
    config.resolve.alias.set('@nativescript/sqlite', resolve(__dirname, '..', '..', 'dist', 'packages', 'sqlite'));
  });

  // Example if you need to share images across demo apps:
  // webpack.Utils.addCopyRule({
  //   from: '../../../tools/images',
  // 	to: 'images',
  //   context: webpack.Utils.project.getProjectFilePath('node_modules')
  // });

  return webpack.resolveConfig();
};
